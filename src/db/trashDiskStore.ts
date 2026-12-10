import {randomUUID,createHash} from 'node:crypto';
import type {SqlDriver,SqlParam} from './sqlDriver.js';
import {canPerform,hasUnrestrictedTableScope,parsePhysicalTableScope,ROOT_ADMIN_PRINCIPAL,type AuthPrincipal,type PermissionScope} from '../auth/authTypes.js';
import {getActivePrincipal} from '../auth/authContext.js';
import {toPlainRow} from './sqlSafety.js';
type Row=Record<string,SqlParam>;
type Image={sql:string;indexes:string[];columns:string[];keys:string[];rowidName?:string;archive:string;count:number;bytes:number;sequence?:number;digest?:string;digestVersion?:2};
type Change={table:string;before?:Image;after?:Image};
export type TrashItem={id:string;kind:string;label:string;deletedAt:string;actor:string;scopes:PermissionScope[]};
type Saved=TrashItem&{version:2;changes:Change[];policies:Row[]};
export type RecordRestoreSelection={table:string;rowIds:Array<string|number>;idColumn?:string};
export type TrashAlert={id:string;code:string;severity:'warning'|'critical';operation:string;kind:string;objectId?:string;rows:number;bytes:number;durationMs:number;timestamp:string;test?:boolean};
const instances=new WeakMap<SqlDriver,TrashStore>();
const linkId=(value:unknown)=>{const text=String(value),n=Number(text);return text.trim()!==''&&Number.isSafeInteger(n)?String(n):text;};
const q=(s:string)=>'"'+s.replaceAll('"','""')+'"';
const metadata=['_mcp_bases','_mcp_tables','_mcp_fields','_mcp_views','_mcp_comments','_mcp_automations','_mcp_automation_runs','_mcp_ui_pages','_mcp_users','_mcp_subscriptions','_mcp_webhooks','_mcp_user_identity_types'];
const selected:Record<string,string[]>={record:['_mcp_comments'],field:['_mcp_fields','_mcp_views','_mcp_ui_pages','_mcp_tables'],table:['_mcp_fields','_mcp_views','_mcp_ui_pages','_mcp_tables','_mcp_comments'],base:metadata.filter(t=>!['_mcp_users','_mcp_subscriptions'].includes(t)),view:['_mcp_views','_mcp_ui_pages'],comment:['_mcp_comments'],automation:['_mcp_automations','_mcp_automation_runs'],page:['_mcp_ui_pages'],user:['_mcp_users','_mcp_user_identity_types'],subscription:['_mcp_subscriptions'],webhook:['_mcp_webhooks','_mcp_subscriptions']};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

/** SQLite-owned archives: rows never enter the tombstone JSON or a whole-table JS array. */
export class TrashStore {
  private depth=0;
  private restoreValidators=new Set<(tables:string[],rows:(table:string)=>Iterable<Row>)=>void>();
  addRestoreValidator(validator:(tables:string[],rows:(table:string)=>Iterable<Row>)=>void){this.restoreValidators.add(validator);return()=>{this.restoreValidators.delete(validator);};}
  private reporter?: (alert:TrashAlert)=>void;
  constructor(private readonly driver:SqlDriver){
    driver.exec('CREATE TABLE IF NOT EXISTS "_mcp_trash" ("id" TEXT PRIMARY KEY,"payload" TEXT NOT NULL,"deleted_at" TEXT NOT NULL)');
    this.migrate();
  }
  setReporter(reporter:(alert:TrashAlert)=>void):void{this.reporter=reporter;}
  private alert(code:string,operation:string,kind:string,id?:string,rows=0,bytes=0,durationMs=0):void{
    const alert:TrashAlert={id:randomUUID(),code,severity:['large_operation','slow_operation','restore_conflict','backup_digest_upgraded'].includes(code)?'warning':'critical',operation,kind,objectId:id,rows,bytes,durationMs,timestamp:new Date().toISOString()};
    // Outside the caller's transaction: an incident must survive a failed operation/rollback.
    queueMicrotask(()=>{try{this.reporter?.(alert);}catch{console.error(JSON.stringify({type:'agentbase.trash.extreme',...alert,delivery:'log-fallback'}));}});
  }
  private failure(error:unknown,operation:string,kind:string,id?:string):void{
    const message=String(error);
    if(/No autorizado|No se puede|no existe|Refusing|does not exist|Nombre de columna reservado|solo lectura/.test(message))return;
    const code=/Conflicto/.test(message)||(operation==='restore'&&/constraint/i.test(message))?'restore_conflict':/full|disk|space|espacio/i.test(message)?'disk_pressure':/verificaci|archive|corrupt|malformed/i.test(message)?'backup_verification_failed':'operation_failed';
    this.alert(code,operation,kind,id);
  }
  private pressure(operation:string,kind:string,id?:string):void{
    const stats=this.driver.storageStats?.();
    if(stats&&stats.availableBytes<64*1024*1024){throw new Error('Espacio de disco insuficiente para garantizar el respaldo; no se modificó nada.');}
  }
  private name():string{return '_mcp_trash_data_'+randomUUID().replaceAll('-','');}
  private exists(table:string):boolean{return !!this.driver.get('SELECT name FROM sqlite_master WHERE type=\'table\' AND name=?',table);}
  private live(table:string):Image|undefined{
    const info=this.driver.get<{sql:string}>('SELECT sql FROM sqlite_master WHERE type=\'table\' AND name=?',table);if(!info)return;
    const columns=this.driver.all<{name:string;pk:number;hidden:number}>(`PRAGMA table_xinfo(${q(table)})`);
    if(columns.some(c=>c.name==='__recovery_rowid__'))throw new Error('Nombre de columna reservado para recuperación.');
    const withoutRowid=/\bWITHOUT\s+ROWID\b/i.test(info.sql);
    const rowidName=withoutRowid?undefined:['_rowid_','rowid','oid'].find(k=>!columns.some(c=>c.name.toLowerCase()===k));
    if(!withoutRowid&&!rowidName)throw new Error('No se puede respaldar una tabla que oculta todos los alias rowid.');
    const sequence=/\bAUTOINCREMENT\b/i.test(info.sql)?this.driver.get<{seq:number}>('SELECT seq FROM sqlite_sequence WHERE name=?',table)?.seq:undefined;
    return {sequence,sql:info.sql,indexes:this.driver.all<{sql:string}>('SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN (\'index\',\'trigger\') AND sql IS NOT NULL ORDER BY name',table).map(r=>r.sql),columns:columns.filter(c=>!c.hidden).map(c=>c.name),keys:rowidName?['__recovery_rowid__']:columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name),rowidName,archive:table,count:0,bytes:0};
  }
  private fields(image:Image):string[]{return [...(image.rowidName?['__recovery_rowid__']:[]),...image.columns];}
  private projection(image:Image,alias=''):string{return this.fields(image).map(k=>`${alias}${q(k==='__recovery_rowid__'?image.rowidName!:k)} AS ${q(k)}`).join(',');}
  private keyEqual(image:Image,left:string,right:string,rightLive=false):string{return image.keys.map(k=>`${left}.${q(k)} IS ${right}.${q(rightLive&&k==='__recovery_rowid__'?image.rowidName!:k)}`).join(' AND ');}
  private rowsEqual(image:Image,left:string,right:string,rightLive=false):string{return this.fields(image).map(k=>{const l=`${left}.${q(k)}`,r=`${right}.${q(rightLive&&k==='__recovery_rowid__'?image.rowidName!:k)}`;return `(${l} IS ${r} AND typeof(${l})=typeof(${r}))`;}).join(' AND ');}
  private digest(image:Image,legacy=false):string{
    const hash=createHash('sha256');
    for(const row of legacy?this.legacyRows(image):this.rows(image))for(const key of this.fields(image)){
      const value=row[key];
      if(value instanceof Uint8Array){hash.update(`bytes:${value.byteLength}:`);hash.update(value);}
      else{const text=String(value);hash.update(`${typeof value}:${Buffer.byteLength(text)}:`);hash.update(text);}
      hash.update('\0');
    }
    return hash.digest('hex');
  }
  private metrics(image:Image):void{
    const sizes=this.fields(image).map(k=>`COALESCE(length(CAST(${q(k)} AS BLOB)),0)`).join('+');
    const row=this.driver.get<{count:number;bytes:number}>(`SELECT COUNT(*) count,COALESCE(SUM(${sizes}),0) bytes FROM ${q(image.archive)}`)!;image.count=Number(row.count);image.bytes=Number(row.bytes);image.digest=this.digest(image);image.digestVersion=2;
  }
  private index(image:Image):void{this.driver.exec(`CREATE UNIQUE INDEX ${q(image.archive+'_key')} ON ${q(image.archive)} (${image.keys.map(q).join(',')})`);}
  private clone(table:string):Image|undefined{
    const live=this.live(table);if(!live)return;
    const image={...live,archive:this.name()};
    this.driver.exec(`CREATE TABLE ${q(image.archive)} AS SELECT ${this.projection(live)} FROM ${q(table)}`);this.index(image);this.metrics(image);
    const count=this.driver.get<{n:number}>(`SELECT COUNT(*) n FROM ${q(table)}`)!.n;
    if(count!==image.count||this.driver.get(`SELECT 1 FROM ${q(image.archive)} b WHERE NOT EXISTS (SELECT 1 FROM ${q(table)} a WHERE ${this.keyEqual(image,'b','a',true)} AND ${this.rowsEqual(image,'b','a',true)}) LIMIT 1`))throw new Error('Falló la verificación del respaldo SQLite.');
    return image;
  }
  private drop(image?:Image):void{if(image)this.driver.exec(`DROP TABLE ${q(image.archive)}`);}
  private targets(kind:string,args:unknown[]):string[]{
    const all=this.driver.all<{name:string;sql:string}>('SELECT name,sql FROM sqlite_master WHERE type=\'table\' AND name NOT LIKE \'sqlite_%\'').filter(t=>!t.name.startsWith('_mcp_')&&t.name!=='agentbase_alerts');
    // SQL triggers/foreign keys can touch tables outside the ordinary Airtable cascade.
    if(this.driver.get('SELECT 1 FROM sqlite_master WHERE type=\'trigger\' LIMIT 1')||all.some(t=>/\bREFERENCES\b/i.test(t.sql)))return [...all.map(t=>t.name),...metadata].filter(t=>this.exists(t));
    const wanted=new Set(selected[kind]??metadata);
    const first=typeof args[0]==='string'?args[0]:undefined,second=typeof args[1]==='string'?args[1]:undefined;
    if(kind==='base'&&first&&this.exists('_mcp_tables'))for(const t of this.driver.all<{physical_table:string}>('SELECT physical_table FROM _mcp_tables WHERE base_id=?',first))wanted.add(t.physical_table);
    if(['record','table','field'].includes(kind)&&first){
      const logical=second&&this.exists('_mcp_tables')?this.driver.get<{physical_table:string}>('SELECT physical_table FROM _mcp_tables WHERE base_id=? AND slug=?',first,second):undefined;
      const physical=logical?.physical_table??first;wanted.add(physical);
      if(kind==='record'&&this.exists('_mcp_fields')){
        const target=this.driver.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',physical);
        if(target){
          const fields=this.driver.all<{base_id:string;table_slug:string;physical_table:string;options_json:string}>(`SELECT f.base_id,f.table_slug,t.physical_table,f.options_json FROM _mcp_fields f JOIN _mcp_tables t ON f.base_id=t.base_id AND f.table_slug=t.slug WHERE f.type='link'`);
          const reachable=new Set([physical]);let changed=true;
          while(changed){changed=false;for(const field of fields){const opts=JSON.parse(field.options_json),targetPhysical=(opts.targetBaseId??field.base_id)==='default'?opts.targetTable:`${opts.targetBaseId??field.base_id}__${opts.targetTable}`;
            if(reachable.has(targetPhysical)&&!reachable.has(field.physical_table)){reachable.add(field.physical_table);changed=true;}
          }}
          for(const table of reachable)wanted.add(table);
        }
      }
    }
    return [...wanted].filter(t=>this.exists(t));
  }
  private *rows(image:Image):Generator<Row>{
    const columns=new Set(this.fields(image).map(name=>name.toLowerCase()));
    const internal=['_rowid_','rowid','oid'].find(name=>!columns.has(name));
    if(!internal)throw new Error('El archivo oculta todos los alias rowid; la papelera se conserva.');
    let alias='__archive_cursor__';while(columns.has(alias.toLowerCase()))alias+='_';
    let cursor=0;
    while(true){
      const batch=this.driver.all<Row>(`SELECT ${q(internal)} AS ${q(alias)},* FROM ${q(image.archive)} WHERE ${q(internal)}>? ORDER BY ${q(internal)} LIMIT 64`,cursor);
      if(!batch.length)return;
      for(const row of batch){cursor=Number(row[alias]);delete row[alias];yield row;}
    }
  }
  // Only for validating the previous digest before a versioned, preservation-only upgrade.
  private *legacyRows(image:Image):Generator<Row>{
    let cursor=0,batches=0;
    while(batches++<=image.count){
      const previous=cursor;
      const batch=this.driver.all<Row>(`SELECT rowid AS "__archive_cursor__",* FROM ${q(image.archive)} WHERE rowid>? ORDER BY rowid LIMIT 64`,cursor);
      if(!batch.length)return;
      for(const row of batch){cursor=Number(row.__archive_cursor__);delete row.__archive_cursor__;yield row;}
      // The old SQLite binding treated NaN as NULL, ending the next scan. Preserve its digest exactly.
      if(!Number.isFinite(cursor))return;
      if(cursor<=previous)throw new Error('No se pudo verificar el digest legado; la papelera se conserva.');
    }
    throw new Error('No se pudo verificar el digest legado; la papelera se conserva.');
  }

  capture<T>(kind:string,label:string,fn:()=>T,args:unknown[]=[]):T{
    if(this.depth)return fn();
    const started=Date.now();let item:Saved|undefined;
    try{
      this.pressure('delete',kind);
      const result=this.driver.transaction(()=>{
        this.depth++;
        try{
          const before=new Map(this.targets(kind,args).map(table=>[table,this.clone(table)!]));
          const value=fn();const changes:Change[]=[];
          for(const [table,b] of before){
            const live=this.live(table);
            if(!live){changes.push({table,before:b});continue;}
            if(!same([b.sql,b.indexes],[live.sql,live.indexes])){changes.push({table,before:b,after:this.clone(table)});continue;}
            const a={...live,archive:this.name()};
            this.driver.exec(`CREATE TABLE ${q(a.archive)} AS SELECT ${this.projection(live,'a.')} FROM ${q(table)} a WHERE NOT EXISTS (SELECT 1 FROM ${q(b.archive)} b WHERE ${this.keyEqual(b,'b','a',true)} AND ${this.rowsEqual(b,'b','a',true)})`);
            this.index(a);
            this.driver.exec(`DELETE FROM ${q(b.archive)} AS b WHERE EXISTS (SELECT 1 FROM ${q(table)} a WHERE ${this.keyEqual(b,'b','a',true)} AND ${this.rowsEqual(b,'b','a',true)})`);
            this.metrics(b);this.metrics(a);
            if(!b.count&&!a.count){this.drop(b);this.drop(a);}else changes.push({table,before:b,after:a});
          }
          if(changes.length){item=this.describe(kind,label,changes);this.driver.run('INSERT INTO _mcp_trash VALUES (?,?,?)',item.id,JSON.stringify(item),item.deletedAt);}
          return value;
        }finally{this.depth--;}
      });
      const bytes=item?.changes.reduce((n,c)=>n+(c.before?.bytes??0)+(c.after?.bytes??0),0)??0;
      const rows=item?.changes.reduce((n,c)=>n+(c.before?.count??0),0)??0;
      if(bytes>=64*1024*1024)this.alert('large_operation','delete',kind,item?.id,rows,bytes,Date.now()-started);
      if(Date.now()-started>=30000)this.alert('slow_operation','delete',kind,item?.id,rows,bytes,Date.now()-started);
      return result;
    }catch(error){this.failure(error,'delete',kind);throw error;}
  }
  private describe(kind:string,label:string,changes:Change[]):Saved{
    const scopes=new Map<string,PermissionScope>(),policies:Row[]=[];
    const addScope=(scope:PermissionScope)=>scopes.set(JSON.stringify(scope),scope);
    for(const c of changes){
      if(!c.table.startsWith('_mcp_')){addScope({physicalTable:c.table,...parsePhysicalTableScope(c.table)});continue;}
      for(const image of [c.before,c.after])if(image)for(const row of this.rows(image)){
        if(typeof row.base_id==='string')addScope({baseId:row.base_id,...(typeof row.table_slug==='string'?{table:row.table_slug}:c.table==='_mcp_tables'?{table:String(row.slug)}:{})});
        if(['_mcp_subscriptions','_mcp_webhooks'].includes(c.table)&&typeof row.table_name==='string'&&row.table_name!=='*')addScope({physicalTable:row.table_name,...parsePhysicalTableScope(row.table_name)});
        if(kind!=='base'&&c.table==='_mcp_automations'&&image===c.before)policies.push(row);
      }
    }
    return {version:2,id:randomUUID(),kind,label,deletedAt:new Date().toISOString(),actor:getActivePrincipal(ROOT_ADMIN_PRINCIPAL).id,scopes:[...scopes.values()],policies,changes};
  }
  private permitted(item:Saved,p:AuthPrincipal):boolean{
    if(p.isRootAdmin)return true;
    if(item.kind==='webhook')return item.scopes.every(scope=>canPerform(p,'admin',scope));
    if(item.kind==='user'||item.kind==='base'||!item.scopes.length)return canPerform(p,'admin')&&hasUnrestrictedTableScope(p);
    for(const row of item.policies){const baseId=String(row.base_id),trigger=JSON.parse(String(row.trigger_json)),actions=JSON.parse(String(row.actions_json));
      if(!canPerform(p,'automations',{baseId}))return false;
      if(trigger.table==='*'?!hasUnrestrictedTableScope(p,['read','automations'],baseId):!canPerform(p,'read',{baseId,table:trigger.table}))return false;
      for(const action of actions){if(action.type==='webhook')continue;const targetBase=action.baseId??baseId,table=action.table??trigger.table,needed=action.type==='create_record'||action.type==='add_comment'?'create':action.type==='update_record'?'update':'delete';if(!canPerform(p,'automations',{baseId:targetBase})||(table==='*'?!hasUnrestrictedTableScope(p,[needed],targetBase):!canPerform(p,needed,{baseId:targetBase,table})))return false;}
    }
    const action=['table','field','page','view'].includes(item.kind)?'schema':item.kind==='automation'?'automations':item.kind==='subscription'?'events':'create';
    return item.scopes.every(scope=>canPerform(p,'read',scope)&&canPerform(p,action,scope)&&canPerform(p,'update',scope));
  }
  list(principal:AuthPrincipal):TrashItem[]{return this.driver.all<{payload:string}>('SELECT payload FROM _mcp_trash ORDER BY deleted_at DESC').map(r=>JSON.parse(r.payload) as Saved).filter(i=>this.permitted(i,principal)).map(({changes:_,policies:__,version:___,...item})=>item);}
  private matchesFull(table:string,archive:Image,current:Image):boolean{
    if(!same([archive.sql,archive.indexes],[current.sql,current.indexes]))return false;
    if(Number(this.driver.get<{n:number}>(`SELECT COUNT(*) n FROM ${q(table)}`)!.n)!==archive.count)return false;
    return !this.driver.get(`SELECT 1 FROM ${q(archive.archive)} b WHERE NOT EXISTS(SELECT 1 FROM ${q(table)} a WHERE ${this.keyEqual(archive,'b','a',true)} AND ${this.rowsEqual(archive,'b','a',true)}) LIMIT 1`);
  }
  private insert(table:string,image:Image):void{
    const fields=this.fields(image),dest=fields.map(k=>q(k==='__recovery_rowid__'?image.rowidName!:k));
    const values=fields.map(k=>table==='_mcp_users'&&k==='enabled'?'0':table==='_mcp_users'&&k==='token_hash'?'lower(hex(randomblob(32)))':table==='_mcp_users'&&k==='token_prefix'?"'revoked'":q(k));
    this.driver.exec(`INSERT INTO ${q(table)} (${dest.join(',')}) SELECT ${values.join(',')} FROM ${q(image.archive)}`);
  }
  private load(id:string,principal:AuthPrincipal):Saved {
    const raw=this.driver.get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id);
    if(!raw)throw new Error('No se puede seleccionar: la entrada de papelera ya no existe.');
    const saved=JSON.parse(raw.payload) as Saved;
    if(!this.permitted(saved,principal))throw new Error('No autorizado para restaurar este objeto.');
    return saved;
  }
  private verify(saved:Saved):void {
    for(const change of saved.changes)for(const image of [change.before,change.after])if(image){
      if(!this.exists(image.archive)||!image.digest||this.digest(image)!==image.digest)throw new Error('Falló la verificación SHA-256 del respaldo; la papelera se conserva.');
    }
  }
  private recordSource(saved:Saved,table:string,idColumn?:string) {
    if(saved.kind!=='record')throw new Error('No se puede seleccionar registros de una eliminación de esquema; restaura primero el objeto completo.');
    const change=saved.changes.find(c=>c.table===table&&!c.table.startsWith('_mcp_'));
    if(!change?.before||!change.after||!same([change.before.sql,change.before.indexes],[change.after.sql,change.after.indexes]))throw new Error('No se puede seleccionar: la entrada no contiene un borrado de registros de esta tabla.');
    const b=change.before,a=change.after;
    const pk=this.exists(table)?this.driver.all<{name:string;pk:number}>(`PRAGMA table_info(${q(table)})`).filter(c=>c.pk).sort((x,y)=>x.pk-y.pk):[];
    const defaultColumn=pk.length===1&&pk[0].name!=='rowid'?pk[0].name:b.rowidName?'__recovery_rowid__':b.keys.length===1?b.keys[0]:undefined;
    const column=idColumn==='rowid'&&b.rowidName?'__recovery_rowid__':idColumn??defaultColumn;
    if(!column||!this.fields(b).includes(column))throw new Error('No se puede seleccionar: indica una columna identificadora válida o rowid.');
    const deleted=`NOT EXISTS(SELECT 1 FROM ${q(a.archive)} a WHERE ${this.keyEqual(b,'b','a')})`;
    const counts=this.driver.get<{n:number;unique_count:number}>(`SELECT COUNT(*) n,COUNT(DISTINCT ${q(column)}) unique_count FROM ${q(b.archive)} b WHERE ${deleted}`)!;
    if(counts.n!==counts.unique_count)throw new Error('No se puede seleccionar por una columna con valores nulos o duplicados; usa una clave única o rowid.');
    return {b,a,change,column,deleted,total:Number(counts.n),recordColumn:pk.length===1?pk[0].name:b.rowidName?'__recovery_rowid__':column};
  }
  private recordLabel(table:string):string {
    const target=this.exists('_mcp_tables')?this.driver.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',table):undefined;
    return target?(target.base_id==='default'?target.slug:`${target.base_id} · ${target.slug}`):table;
  }
  listRecordTables(id:string,principal:AuthPrincipal) {
    const saved=this.load(id,principal);
    if(saved.kind!=='record')return [];
    const tables=[];
    for(const change of saved.changes){
      if(change.table.startsWith('_mcp_'))continue;
      try{
        const source=this.recordSource(saved,change.table);
        if(source.total)tables.push({table:change.table,label:this.recordLabel(change.table),idColumn:source.column==='__recovery_rowid__'?'rowid':source.column,total:source.total});
      }catch{/* Schema changes and unsupported identifiers still allow full restoration. */}
    }
    return tables;
  }
  listRecords(id:string,principal:AuthPrincipal,options:{table:string;idColumn?:string;columns?:string[];limit?:number;offset?:number;preview?:boolean}) {
    const saved=this.load(id,principal),source=this.recordSource(saved,options.table,options.idColumn);
    const limit=Math.min(Math.max(options.limit??25,1),100),offset=Math.max(options.offset??0,0);
    const fields=options.columns??(options.preview?source.b.columns.slice(0,40):this.fields(source.b));
    if(!fields.length||fields.some(c=>!this.fields(source.b).includes(c)))throw new Error('No se puede seleccionar una columna inexistente del respaldo.');
    const columns=[...new Set([source.column,...fields])];
    const projection=columns.map(column=>{
      const name=q(column);
      return !options.preview||column===source.column?name:`CASE WHEN typeof(${name})='blob' THEN '[Binario: '||length(${name})||' bytes]' WHEN typeof(${name})='text' AND length(${name})>240 THEN substr(${name},1,240)||'…' ELSE ${name} END AS ${name}`;
    }).join(',');
    const rows=this.driver.all<Row>(`SELECT ${projection} FROM ${q(source.b.archive)} b WHERE ${source.deleted} ORDER BY ${source.b.keys.map(q).join(',')} LIMIT ? OFFSET ?`,limit,offset).map(row=>toPlainRow(row));
    return {mode:'trash-records',id,table:options.table,tableLabel:this.recordLabel(options.table),idColumn:source.column==='__recovery_rowid__'?'rowid':source.column,rowIdKey:source.column,rows,total:source.total,limit,offset,preview:!!options.preview};
  }
  private subset(image:Image,where:string,params:SqlParam[]=[]):Image {
    const output={...image,archive:this.name()};
    this.driver.run(`CREATE TABLE ${q(output.archive)} AS SELECT * FROM ${q(image.archive)} b WHERE ${where}`,...params);
    this.index(output);this.metrics(output);return output;
  }
  private replaceRow(image:Image,row:Row):void {
    const fields=this.fields(image);
    this.driver.run(`UPDATE ${q(image.archive)} SET ${fields.map(k=>q(k)+'=?').join(',')} WHERE ${image.keys.map(k=>q(k)+' IS ?').join(' AND ')}`,...fields.map(k=>row[k]),...image.keys.map(k=>row[k]));
  }
  private eraseRow(image:Image,row:Row):void {
    this.driver.run(`DELETE FROM ${q(image.archive)} WHERE ${image.keys.map(k=>q(k)+' IS ?').join(' AND ')}`,...image.keys.map(k=>row[k]));
  }
  /** Attribute materialized relation updates to the selected source IDs, including chains. */
  private relationEffects(saved:Saved,table:string,source:ReturnType<TrashStore['recordSource']>,selectedIds:Set<string>){
    const result=new Map<string,Map<string,Map<string,boolean>>>();
    if(!this.exists('_mcp_relations')||!this.exists('_mcp_tables'))return result;
    const rules=this.driver.all<{source_physical:string;target_physical:string;link_field:string;mapping_json:string}>(`SELECT s.physical_table source_physical,t.physical_table target_physical,r.link_field,r.mapping_json FROM _mcp_relations r JOIN _mcp_tables s ON s.base_id=r.source_base AND s.slug=r.source_table JOIN _mcp_tables t ON t.base_id=r.target_base AND t.slug=r.target_table`);
    const affected=new Map<string,Set<string>>(),chosen=new Map<string,Set<string>>([[table,selectedIds]]);
    const includes=(physical:string,id:string,selected:boolean)=>{
      if(selected)return [...(chosen.get(physical)??[])].some(value=>linkId(value)===linkId(id));
      if(physical!==table)return [...(affected.get(physical)??[])].some(value=>linkId(value)===linkId(id));
      return !!this.driver.get(`SELECT 1 FROM ${q(source.b.archive)} b WHERE ${source.deleted} AND ${q(source.recordColumn)}=?`,id);
    };
    let dirty=true,round=0;
    while(dirty&&round++<32){dirty=false;
      for(const rule of rules){const change=saved.changes.find(c=>c.table===rule.target_physical);if(!change?.before)continue;
        const mappings=JSON.parse(rule.mapping_json) as Array<{targetField:string}>;
        for(const row of this.rows(change.before)){
          const id=String(row.id),parent=String(row[rule.link_field]);if(!includes(rule.source_physical,parent,false))continue;
          const isChosen=includes(rule.source_physical,parent,true);
          for(const [map,include] of [[affected,true],[chosen,isChosen]] as const)if(include){let set=map.get(rule.target_physical);if(!set){set=new Set();map.set(rule.target_physical,set);}if(!set.has(id)){set.add(id);dirty=true;}}
          let rows=result.get(rule.target_physical);if(!rows){rows=new Map();result.set(rule.target_physical,rows);}let fields=rows.get(id);if(!fields){fields=new Map();rows.set(id,fields);}
          for(const field of [...mappings.map(m=>m.targetField),'updated_at'])fields.set(field,(fields.get(field)??false)||isChosen);
        }
      }
    }
    if(dirty)throw new Error('No se puede atribuir esta cadena de relaciones; restaura la operación completa.');return result;
  }
  /** Restore a slice of an undo journal, then retain the unconsumed rows under the same id. */
  restoreRecords(id:string,principal:AuthPrincipal,selection:RecordRestoreSelection,onRow?:(table:string,before:Row|undefined,after:Row)=>void) {
    try{return this.driver.transaction(()=>{
      const saved=this.load(id,principal);this.verify(saved);this.pressure('restore','record',id);
      const source=this.recordSource(saved,selection.table,selection.idColumn);
      const requested=[...new Map(selection.rowIds.map(value=>[String(value),value])).values()];
      if(!requested.length||requested.length>1000)throw new Error('No se puede seleccionar: elige entre 1 y 1000 identificadores.');
      const primary=this.subset(source.b,`${source.deleted} AND ${q(source.column)} IN (${requested.map(()=>'?').join(',')})`,requested);
      if(primary.count!==requested.length)throw new Error('No se puede seleccionar: alguno de los identificadores no está eliminado en esta entrada.');
      const chosen=[...this.rows(primary)],recordIds=new Set(chosen.map(row=>String(row[source.recordColumn])));
      const selectedCommentIds=new Set([...recordIds].map(linkId));
      const relationEffects=this.relationEffects(saved,selection.table,source,recordIds);
      const empty=this.subset(source.a,'0');
      const selectedChanges:Change[]=[{table:selection.table,before:primary,after:empty}];
      const remove: Array<{image:Image;row:Row}>=chosen.map(row=>({image:source.b,row}));
      const rebase:Array<{image:Image;row:Row}>=[];
      const target=this.exists('_mcp_tables')?this.driver.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',selection.table):undefined;
      // Incoming link fields are the only built-in updates made by record deletion.
      const links=new Map<string,Array<{name:string;multiple:boolean}>>();
      if(target&&this.exists('_mcp_fields'))for(const field of this.driver.all<{base_id:string;physical_table:string;name:string;options_json:string}>("SELECT f.base_id,t.physical_table,f.name,f.options_json FROM _mcp_fields f JOIN _mcp_tables t ON t.base_id=f.base_id AND t.slug=f.table_slug WHERE f.type='link'")){
        const options=JSON.parse(field.options_json);if(options.targetTable!==target.slug||(options.targetBaseId??field.base_id)!==target.base_id)continue;
        const list=links.get(field.physical_table)??[];list.push({name:field.name,multiple:!!options.multiple});links.set(field.physical_table,list);
      }
      for(const change of saved.changes){
        const b=change.before,a=change.after;if(!b||!a||!same([b.sql,b.indexes],[a.sql,a.indexes]))throw new Error('No se puede separar un borrado con cambios de esquema; restaura la operación completa.');
        if(change.table==='_mcp_comments'){
          if(a.count||(!target&&b.count))throw new Error('No se puede separar una modificación de comentarios ajena al borrado.');
          const comments=this.subset(b,'0'),commentsAfter=this.subset(a,'0');
          for(const row of this.rows(b))if(target&&row.base_id===target.base_id&&row.table_slug===target.slug&&selectedCommentIds.has(linkId(row.row_id))){
            const expected=this.driver.get<Row>(`SELECT * FROM ${q(a.archive)} WHERE ${b.keys.map(k=>q(k)+' IS ?').join(' AND ')}`,...b.keys.map(k=>row[k]));
            if(expected)throw new Error('No se puede separar una modificación de comentarios; restaura la operación completa.');
            this.driver.run(`INSERT INTO ${q(comments.archive)} VALUES (${this.fields(b).map(()=>'?').join(',')})`,...this.fields(b).map(k=>row[k]));remove.push({image:b,row});
          }
          this.metrics(comments);this.metrics(commentsAfter);if(comments.count)selectedChanges.push({table:change.table,before:comments,after:commentsAfter});else{this.drop(comments);this.drop(commentsAfter);}continue;
        }
        if(change.table.startsWith('_mcp_'))throw new Error('No se puede separar esta cascada de metadatos; restaura la operación completa.');
        const linkFields=links.get(change.table)??[];
        if(change.table!==selection.table&&!linkFields.length&&!relationEffects.has(change.table)&&(b.count||a.count))throw new Error('No se puede atribuir la cascada a registros concretos; restaura la operación completa.');
        if(this.driver.get(`SELECT 1 FROM ${q(a.archive)} a WHERE NOT EXISTS(SELECT 1 FROM ${q(b.archive)} b WHERE ${this.keyEqual(b,'b','a')}) LIMIT 1`))throw new Error('No se puede separar un borrado que creó otros registros.');
        const updatesBefore=this.subset(b,'0'),updatesAfter=this.subset(a,'0');
        for(const beforeRow of this.rows(b)){
          const afterRow=this.driver.get<Row>(`SELECT * FROM ${q(a.archive)} WHERE ${b.keys.map(k=>q(k)+' IS ?').join(' AND ')}`,...b.keys.map(k=>beforeRow[k]));
          if(!afterRow){if(change.table===selection.table)continue;throw new Error('No se puede atribuir la cascada a registros concretos; restaura la operación completa.');}
          const intermediate={...afterRow};
          for(const field of this.fields(b))if(!this.cellsIdentical(beforeRow[field],afterRow[field])){
            const link=linkFields.find(f=>f.name===field);
            if(!link){const effect=relationEffects.get(change.table)?.get(String(beforeRow.id))?.get(field);
              if(effect===undefined)throw new Error('No se puede separar un efecto de trigger o una modificación ajena a los enlaces de Airtable.');
              if(effect)intermediate[field]=beforeRow[field];continue;
            }
            if(!link.multiple){if([...recordIds].some(id=>linkId(id)===linkId(beforeRow[field])))intermediate[field]=beforeRow[field];}
            else{
              const original=JSON.parse(String(beforeRow[field]??'[]')) as unknown[],remaining=JSON.parse(String(afterRow[field]??'[]')) as unknown[];
              const keep=original.filter(value=>[...recordIds].some(id=>linkId(id)===linkId(value))||remaining.some(item=>linkId(item)===linkId(value)));
              intermediate[field]=keep.length===original.length?beforeRow[field]:JSON.stringify(keep);
            }
          }
          if(this.rowsIdentical(b,intermediate,afterRow))continue;
          for(const [image,row] of [[updatesBefore,intermediate],[updatesAfter,afterRow]] as const)this.driver.run(`INSERT INTO ${q(image.archive)} VALUES (${this.fields(image).map(()=>'?').join(',')})`,...this.fields(image).map(k=>row[k]));
          if(this.rowsIdentical(b,intermediate,beforeRow)){remove.push({image:b,row:beforeRow},{image:a,row:afterRow});}
          else rebase.push({image:a,row:intermediate});
        }
        this.metrics(updatesBefore);this.metrics(updatesAfter);
        if(updatesBefore.count)selectedChanges.push({table:change.table,before:updatesBefore,after:updatesAfter});else{this.drop(updatesBefore);this.drop(updatesAfter);}
      }
      const slice=this.describe('record',saved.label,selectedChanges);slice.id=id;slice.actor=saved.actor;slice.deletedAt=saved.deletedAt;
      this.driver.run('UPDATE _mcp_trash SET payload=? WHERE id=?',JSON.stringify(slice),id);
      const result=this.restore(id,principal,onRow);
      for(const item of remove)this.eraseRow(item.image,item.row);for(const item of rebase)this.replaceRow(item.image,item.row);
      const pending:Change[]=[];
      for(const change of saved.changes){if(change.before)this.metrics(change.before);if(change.after)this.metrics(change.after);if((change.before?.count??0)||(change.after?.count??0))pending.push(change);else{this.drop(change.before);this.drop(change.after);}}
      if(pending.length){const remaining=this.describe('record',saved.label,pending);Object.assign(remaining,{id,actor:saved.actor,deletedAt:saved.deletedAt});this.driver.run('INSERT INTO _mcp_trash VALUES (?,?,?)',id,JSON.stringify(remaining),saved.deletedAt);}
      const remainingRowCount=this.exists(source.b.archive)?this.driver.get<{n:number}>(`SELECT COUNT(*) n FROM ${q(source.b.archive)} b WHERE ${source.deleted}`)?.n??0:0;
      return {...result,id,partial:pending.length>0,restoredRowIds:chosen.map(row=>row[source.column]),restoredCount:chosen.length,remainingRowCount:Number(remainingRowCount)};
    });}catch(error){this.failure(error,'restore','record',id);throw error;}
  }
  private rowsIdentical(image:Image,left:Row,right:Row):boolean {
    return this.fields(image).every(key=>this.cellsIdentical(left[key],right[key]));
  }
  private cellsIdentical(left:SqlParam,right:SqlParam):boolean {
    return left instanceof Uint8Array&&right instanceof Uint8Array?Buffer.from(left).equals(Buffer.from(right)):Object.is(left,right);
  }
  restore(id:string,principal:AuthPrincipal,onRow?:(table:string,before:Row|undefined,after:Row)=>void):{restored:boolean;item?:TrashItem;tables?:string[]}{
    const started=Date.now();let kind='unknown';
    try{return this.driver.transaction(()=>{
      const raw=this.driver.get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id);if(!raw)return {restored:false};
      const saved=JSON.parse(raw.payload) as Saved;kind=saved.kind;if(!this.permitted(saved,principal))throw new Error('No autorizado para restaurar este objeto.');this.pressure('restore',kind,id);
      const conflict=(table:string):never=>{throw new Error(`Conflicto al restaurar ${table}: hay cambios posteriores o una dependencia ausente. La papelera se conserva.`);};
      const changesBase=saved.changes.some(c=>c.table==='_mcp_bases'),changesTables=saved.changes.some(c=>c.table==='_mcp_tables');
      for(const scope of saved.scopes){if(saved.kind==='webhook'){if(scope.physicalTable&&!this.exists(scope.physicalTable))conflict(scope.physicalTable);continue;}if(scope.baseId&&!changesBase&&this.exists('_mcp_bases')&&!this.driver.get('SELECT id FROM _mcp_bases WHERE id=?',scope.baseId))conflict(scope.baseId);if(scope.table&&!changesTables&&this.exists('_mcp_tables')&&saved.kind!=='subscription'&&saved.changes.some(c=>c.table.startsWith('_mcp_')&&c.table!=='_mcp_subscriptions')&&!this.driver.get('SELECT id FROM _mcp_tables WHERE base_id=? AND slug=?',scope.baseId??'default',scope.table))conflict(scope.table);}
      // Verify archived bytes before applying any undo, including old-format migrations.
      for(const change of saved.changes)for(const image of [change.before,change.after])if(image){
        if(!this.exists(image.archive)||!image.digest||this.digest(image)!==image.digest)throw new Error('Falló la verificación SHA-256 del respaldo; la papelera se conserva.');
      }
      // Check every conflict before touching the live data.
      for(const {table,before:b,after:a} of saved.changes){
        if(!b)throw new Error('Respaldo inválido.');const current=this.live(table);
        if(!a){if(current)conflict(table);continue;}
        if(!same([b.sql,b.indexes],[a.sql,a.indexes])){if(!current||!this.matchesFull(table,a,current))conflict(table);for(const other of this.driver.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_mcp_%'"))if(this.driver.all<{table:string}>(`PRAGMA foreign_key_list(${q(other.name)})`).some(f=>f.table===table))conflict(table);continue;}
        if(!current||!same([a.sql,a.indexes],[current.sql,current.indexes]))conflict(table);
        if(this.driver.get(`SELECT 1 FROM ${q(a.archive)} x WHERE NOT EXISTS(SELECT 1 FROM ${q(table)} a WHERE ${this.keyEqual(a,'x','a',true)} AND ${this.rowsEqual(a,'x','a',true)}) LIMIT 1`))conflict(table);
        if(this.driver.get(`SELECT 1 FROM ${q(b.archive)} x JOIN ${q(table)} a ON ${this.keyEqual(b,'x','a',true)} WHERE NOT EXISTS(SELECT 1 FROM ${q(a.archive)} y WHERE ${this.keyEqual(b,'x','y')}) LIMIT 1`))conflict(table);
      }
      const triggerSql=new Set(this.driver.all<{name:string;sql:string}>("SELECT name,sql FROM sqlite_master WHERE type='trigger'").map(trigger=>{this.driver.exec(`DROP TRIGGER ${q(trigger.name)}`);return trigger.sql;}));
      for(const c of saved.changes)for(const sql of c.before?.indexes??[])if(/^CREATE\s+(TEMP(?:ORARY)?\s+)?TRIGGER/i.test(sql))triggerSql.add(sql);
      const emit=saved.kind==='record'&&saved.changes.reduce((n,c)=>n+(c.before?.count??0),0)<=100&&saved.changes.reduce((n,c)=>n+(c.before?.bytes??0)+(c.after?.bytes??0),0)<=1024*1024;
      for(const {table,before:b,after:a} of saved.changes){
        if(!b)throw new Error('Respaldo inválido.');
        if(!a||!same([b.sql,b.indexes],[a.sql,a.indexes])){
          if(a)this.driver.exec(`DROP TABLE ${q(table)}`);this.driver.exec(b.sql);this.insert(table,b);for(const sql of b.indexes)if(!/^CREATE\s+(TEMP(?:ORARY)?\s+)?TRIGGER/i.test(sql))this.driver.exec(sql);
          if(b.sequence!==undefined)this.driver.run('UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name=?',b.sequence,table);
        }else{
          const fields=this.fields(b);
          this.driver.exec(`UPDATE ${q(table)} AS live SET ${fields.map(k=>`${q(k==='__recovery_rowid__'?b.rowidName!:k)}=(SELECT x.${q(k)} FROM ${q(b.archive)} x WHERE ${this.keyEqual(b,'x','live',true)})`).join(',')} WHERE EXISTS(SELECT 1 FROM ${q(b.archive)} x WHERE ${this.keyEqual(b,'x','live',true)}) AND EXISTS(SELECT 1 FROM ${q(a.archive)} x WHERE ${this.keyEqual(a,'x','live',true)})`);
          this.driver.exec(`DELETE FROM ${q(table)} AS live WHERE EXISTS(SELECT 1 FROM ${q(a.archive)} x WHERE ${this.keyEqual(a,'x','live',true)}) AND NOT EXISTS(SELECT 1 FROM ${q(b.archive)} x WHERE ${this.keyEqual(b,'x','live',true)})`);
          const added={...b,archive:this.name()};this.driver.exec(`CREATE TABLE ${q(added.archive)} AS SELECT x.* FROM ${q(b.archive)} x WHERE NOT EXISTS(SELECT 1 FROM ${q(a.archive)} y WHERE ${this.keyEqual(b,'x','y')})`);this.insert(table,added);this.drop(added);
        }
        if(emit&&!table.startsWith('_mcp_'))for(const row of this.rows(b)){const before=a?this.driver.get<Row>(`SELECT * FROM ${q(a.archive)} WHERE ${b.keys.map(k=>q(k)+' IS ?').join(' AND ')}`,...b.keys.map(k=>row[k])):undefined;onRow?.(table,before,row);}
      }
      for(const c of saved.changes)if(c.before&&(c.table==='_mcp_comments'||c.table==='_mcp_ui_pages'))for(const row of this.rows(c.before)){
        if(c.table==='_mcp_comments'){const physical=row.base_id==='default'?String(row.table_slug):`${row.base_id}__${row.table_slug}`;if(!this.driver.get(`SELECT id FROM ${q(physical)} WHERE id=?`,String(row.row_id)))conflict(physical);}
        else{const config=JSON.parse(String(row.config_json));if(config.viewId&&!this.driver.get('SELECT id FROM _mcp_views WHERE id=?',String(config.viewId)))conflict(String(config.viewId));}
      }
      const restoredRows=(table:string):Iterable<Row>=>{
        const image=saved.changes.find(c=>c.table===table)?.before;
        if(!image)return [];
        const self=this;
        return (function*(){for(const archived of self.rows(image)){
          const current=self.driver.get<Row>(`SELECT * FROM ${q(table)} WHERE ${image.keys.map(k=>q(k==='__recovery_rowid__'?image.rowidName!:k)+' IS ?').join(' AND ')}`,...image.keys.map(k=>archived[k]));
          if(current)yield current;
        }})();
      };
      for(const validate of this.restoreValidators)validate(saved.changes.filter(c=>!c.table.startsWith('_mcp_')).map(c=>c.table),restoredRows);
      for(const sql of triggerSql)this.driver.exec(sql);
      for(const c of saved.changes){this.drop(c.before);this.drop(c.after);}this.driver.run('DELETE FROM _mcp_trash WHERE id=?',id);
      const bytes=saved.changes.reduce((n,c)=>n+(c.before?.bytes??0),0),rows=saved.changes.reduce((n,c)=>n+(c.before?.count??0),0);
      if(bytes>=64*1024*1024)this.alert('large_operation','restore',kind,id,rows,bytes,Date.now()-started);if(Date.now()-started>=30000)this.alert('slow_operation','restore',kind,id,rows,bytes,Date.now()-started);
      const {changes:_,policies:__,version:___,...item}=saved;return {restored:true,item,tables:saved.changes.filter(c=>!c.table.startsWith('_mcp_')).map(c=>c.table)};
    });}catch(error){this.failure(error,'restore',kind,id);throw error;}
  }
  private migrate():void{
    // Existing v1 payloads were bounded; migrate one tombstone at a time, never all payloads at once.
    for(const {id} of this.driver.all<{id:string}>('SELECT id FROM _mcp_trash'))this.driver.transaction(()=>{
      const raw=this.driver.get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!;
      const saved=JSON.parse(raw.payload,(_k,v)=>v&&typeof v==='object'&&'$bytes'in v?new Uint8Array(v.$bytes):v&&typeof v==='object'&&'$bigint'in v?BigInt(v.$bigint):v);
      if(saved.version===2){
        let upgraded=false;
        for(const change of saved.changes)for(const image of [change.before,change.after])if(image&&!image.digestVersion&&image.columns.some((name:string)=>['rowid','__archive_cursor__'].includes(name.toLowerCase()))){
          if(!this.exists(image.archive)||Number(this.driver.get<{n:number}>(`SELECT COUNT(*) n FROM ${q(image.archive)}`)!.n)!==image.count)throw new Error('Falló la verificación del archivo legado; la papelera se conserva.');
          const full=this.digest(image);
          if(full!==image.digest){
            if(this.digest(image,true)!==image.digest)throw new Error('Falló la verificación SHA-256 del archivo legado; la papelera se conserva.');
            // The previous implementation did not cover every row. Do not claim retrospective integrity.
            this.alert('backup_digest_upgraded','migration',saved.kind,saved.id,image.count,image.bytes);
          }
          image.digest=full;image.digestVersion=2;upgraded=true;
        }
        if(upgraded)this.driver.run('UPDATE _mcp_trash SET payload=? WHERE id=?',JSON.stringify(saved),id);
        return;
      }
      for(const change of saved.changes)for(const side of ['before','after']){
        const old=change[side];if(!old)continue;const rows=old.rows as Row[];
        const useRowid=old.keys[0]==='__recovery_rowid__';const image:Image={sql:old.sql,indexes:old.indexes,columns:old.columns,keys:old.keys,rowidName:useRowid?'_rowid_':undefined,archive:this.name(),count:0,bytes:0};
        const fields=this.fields(image);this.driver.exec(`CREATE TABLE ${q(image.archive)} (${fields.map(q).join(',')})`);
        for(const row of rows)this.driver.run(`INSERT INTO ${q(image.archive)} VALUES (${fields.map(()=>'?').join(',')})`,...fields.map(k=>row[k]));
        this.index(image);this.metrics(image);change[side]=image;
      }
      const details=this.describe(saved.kind,saved.label,saved.changes);const converted={...details,id:saved.id,deletedAt:saved.deletedAt,actor:saved.actor,scopes:saved.scopes};
      this.driver.run('UPDATE _mcp_trash SET payload=? WHERE id=?',JSON.stringify(converted),id);
    });
  }
}
export function getTrash(driver:SqlDriver):TrashStore{let trash=instances.get(driver);if(!trash){trash=new TrashStore(driver);instances.set(driver,trash);}return trash;}
export function protectDeletion<T extends object>(target:T,driver:SqlDriver,method:keyof T,kind:string,transaction?:<R>(fn:()=>R)=>R):void{
  const original=target[method];if(typeof original!=='function')throw new Error(`Método de papelera ausente: ${String(method)}`);
  Object.defineProperty(target,method,{configurable:true,writable:true,value:(...args:unknown[])=>{const invoke=()=>getTrash(driver).capture(kind,`${kind}: ${args.slice(0,3).filter(a=>typeof a==='string'||typeof a==='number').join(' / ')}`,()=>Reflect.apply(original,target,args),args);return transaction?transaction(invoke):invoke();}});
}
