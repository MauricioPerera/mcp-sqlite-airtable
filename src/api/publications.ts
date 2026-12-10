import {BoundedSseQueue} from '../events/boundedSse.js';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import * as z from 'zod/v4';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import {AuthStore} from '../auth/authStore.js';
import {assertPermission,ROOT_ADMIN_PRINCIPAL,type AuthPrincipal,type PermissionAction} from '../auth/authTypes.js';
import {runWithPrincipal} from '../auth/authContext.js';
import {TooManyStreamListenersError,type EventHub} from '../events/eventHub.js';
import {matchesAllFilters} from '../events/filterEngine.js';
import {FilterConditionSchema,encodeCursor,decodeCursor,type EventOccurrence} from '../types.js';
import {ApiHttpError,parseApiFilters,parseApiSorts,parsePagination,readApiJsonBody} from './restApi.js';
import {isVirtualField,hydrateRecords} from '../airtable/fieldEngine.js';

export const PUBLISHED_API_PREFIX='/api/published/';
export const API_KEY_PREFIX='ab_api_';
const identifier=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).refine(s=>!['__proto__','constructor','prototype'].includes(s));
const slug=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const ApiOperationSchema=z.enum(['read','create','update','delete','events']);
type Operation=z.infer<typeof ApiOperationSchema>;
const originSchema=z.string().transform(s=>{const u=new URL(s);if(u.origin!==s||u.username||u.password||(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname))))throw new Error('Usa un origen HTTPS exacto o localhost de desarrollo.');return u.origin;});
export const ApiResourceSchema=z.object({name:slug,kind:z.enum(['airtable','sqlite']).default('airtable'),baseId:identifier.default('default'),table:identifier,readFields:z.array(identifier).min(1).max(100),writeFields:z.array(identifier).max(100).default([]),operations:z.array(ApiOperationSchema).min(1).max(5).default(['read']),filters:z.array(FilterConditionSchema).max(30).default([]),maxPageSize:z.number().int().min(1).max(1000).default(100)}).strict();
export const ApiPublicationSchema=z.object({slug,title:z.string().min(1).max(120),authMode:z.enum(['private','public_read']).default('private'),allowedOrigins:z.array(originSchema).max(30).default([]),resources:z.array(ApiResourceSchema).min(1).max(30),enabled:z.boolean().default(true)}).strict();
export type ApiResource=z.infer<typeof ApiResourceSchema>;
export type ApiPublication=z.infer<typeof ApiPublicationSchema>&{id:string;ownerId:string;archived:boolean;revision:number};
const scopesSchema=z.array(z.object({resource:slug,operations:z.array(ApiOperationSchema).min(1).max(5)}).strict()).min(1).max(30);
export const ApiKeyInputSchema=z.object({publicationId:z.string(),name:z.string().min(1).max(120),userId:z.string().optional(),scopes:scopesSchema,expiresAt:z.iso.datetime()}).strict();
type ApiKey=Record<string,unknown>&{id:string;publication_id:string;user_id:string;name:string;token_hash:string;prefix:string;scopes_json:string;expires_at:string;enabled:number;created_at:string};
type Credential={identity:AuthPrincipal;key?:ApiKey};
type TableMeta={physical:string;pk:string;fields:Map<string,{type:string;virtual:boolean;required:boolean;defaultValue?:unknown;options?:Record<string,unknown>}>};
type IdentityResolver=(token:string)=>AuthPrincipal|null;
class HttpError extends Error{constructor(public status:number,public code:string){super(code);}}
function fail(status:number,code:string):never{throw new HttpError(status,code);}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
const managers=new WeakMap<SqliteStoreCore,ApiPublications>();
export function getApiPublications(store:SqliteStoreCore,at:AirtableEngine,hub:EventHub,auth?:AuthStore){let m=managers.get(store);if(!m){m=new ApiPublications(store,at,hub,auth??new AuthStore(store.getDriver()));managers.set(store,m);}return m;}

export class ApiPublications{
  private readonly db;
  private readonly streams=new Set<{publicationId:string;keyId?:string;close:()=>void}>();
  constructor(private readonly store:SqliteStoreCore,private readonly at:AirtableEngine,private readonly hub:EventHub,private readonly auth:AuthStore){
    this.db=store.getDriver();this.db.exec(`CREATE TABLE IF NOT EXISTS _mcp_api_publications(id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,config_json TEXT NOT NULL,owner_id TEXT NOT NULL,enabled INTEGER NOT NULL,archived INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS _mcp_api_keys(id TEXT PRIMARY KEY,publication_id TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,prefix TEXT NOT NULL,scopes_json TEXT NOT NULL,expires_at TEXT NOT NULL,enabled INTEGER NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS _idx_api_keys_publication ON _mcp_api_keys(publication_id);`);
  }
  private parse(row:Record<string,unknown>):ApiPublication{return{...JSON.parse(String(row.config_json)),id:String(row.id),ownerId:String(row.owner_id),enabled:Boolean(row.enabled),archived:Boolean(row.archived),revision:Number(row.revision)};}
  get(id:string){const row=this.db.get('SELECT * FROM _mcp_api_publications WHERE id=?',id);if(!row)throw new Error('API inexistente.');return this.parse(row);}
  private bySlug(slug:string){const row=this.db.get('SELECT * FROM _mcp_api_publications WHERE slug=?',slug);return row?this.parse(row):null;}
  private scope(r:ApiResource){return r.kind==='airtable'?{baseId:r.baseId,table:r.table}:{physicalTable:r.table};}
  private meta(r:ApiResource):TableMeta{
    if(r.kind==='airtable'){
      const t=this.at.getTable(r.baseId,r.table);const fields:TableMeta['fields']=new Map(t.fields.map(f=>[f.name,{type:f.type,virtual:isVirtualField(f.type),required:f.required,defaultValue:f.defaultValue,options:f.options as Record<string,unknown>}]));
      fields.set('id',{type:'integer',virtual:false,required:true,defaultValue:undefined,options:{}});for(const name of ['created_at','updated_at'])fields.set(name,{type:'datetime',virtual:false,required:true,defaultValue:undefined,options:{}});
      return{physical:t.physicalTable,pk:'id',fields};
    }
    if(r.table.startsWith('_mcp_')||r.table==='agentbase_alerts'||this.at.findTableByPhysicalName(r.table))throw new Error('Usa una tabla SQLite propia sin metadatos internos, o kind:airtable para tablas ricas.');
    const t=this.store.describeTable(r.table);if(!t.primaryKey||t.columns.filter(c=>c.pk).length!==1)throw new Error('La publicación SQLite requiere una clave primaria simple.');
    return{physical:r.table,pk:t.primaryKey,fields:new Map(t.columns.map(c=>[c.name,{type:c.type.toUpperCase().includes('BLOB')?'blob':c.type.toUpperCase().includes('INT')?'integer':/REAL|FLOAT|DOUBLE|NUMERIC/.test(c.type.toUpperCase())?'number':'text',virtual:false,required:Boolean(c.notnull)}]))};
  }
  private access(p:AuthPrincipal,publication:ApiPublication|z.infer<typeof ApiPublicationSchema>){for(const r of publication.resources){assertPermission(p,'admin',this.scope(r));assertPermission(p,'read',this.scope(r));for(const op of r.operations)assertPermission(p,op as PermissionAction,this.scope(r));}}
  private validate(p:AuthPrincipal,input:z.infer<typeof ApiPublicationSchema>){
    this.access(p,input);const names=new Set<string>();
    for(const r of input.resources){
      if(names.has(r.name))throw new Error('Los nombres de recursos deben ser únicos.');names.add(r.name);const m=this.meta(r);
      for(const f of [...r.readFields,...r.writeFields])if(!m.fields.has(f)||m.fields.get(f)?.type==='blob')throw new Error('Selecciona campos existentes compatibles con JSON.');
      for(const f of r.writeFields)if(m.fields.get(f)?.virtual||(r.kind==='airtable'&&['id','created_at','updated_at'].includes(f)))throw new Error('Los campos calculados y de sistema no son escribibles.');
      for(const f of r.filters)if(!m.fields.has(f.column)||m.fields.get(f.column)?.virtual)throw new Error('Los filtros fijos requieren campos físicos.');
      if(r.operations.some(op=>op==='create'||op==='update')&&!r.writeFields.length)throw new Error('Selecciona campos de escritura.');
      if(input.authMode==='public_read'&&r.operations.some(op=>!['read','events'].includes(op)))throw new Error('Una API pública solo admite lectura y eventos.');
    }
  }
  list(p:AuthPrincipal){return this.db.all('SELECT * FROM _mcp_api_publications ORDER BY slug').map(r=>this.parse(r)).filter(r=>{try{this.access(p,r);return true;}catch{return false;}});}
  save(p:AuthPrincipal,input:z.infer<typeof ApiPublicationSchema>,id?:string,revision?:number){const cfg=ApiPublicationSchema.parse(input);return this.store.withTransaction(()=>{
    this.validate(p,cfg);if(id){const old=this.get(id);this.access(p,old);if(old.revision!==revision)throw new Error('La API cambió; actualiza antes de guardar.');if(old.slug!==cfg.slug)throw new Error('El slug es estable; crea otra API para cambiar su URL.');this.db.run('UPDATE _mcp_api_publications SET config_json=?,enabled=?,revision=revision+1 WHERE id=?',JSON.stringify(cfg),cfg.enabled?1:0,id);this.closeStreams(id);return this.get(id);}
    const newId='api_'+randomUUID().replaceAll('-','');this.db.run('INSERT INTO _mcp_api_publications VALUES(?,?,?,?,?,0,1)',newId,cfg.slug,JSON.stringify(cfg),p.id,cfg.enabled?1:0);return this.get(newId);
  });}
  configure(p:AuthPrincipal,id:string,revision:number,action:'pause'|'resume'|'archive'|'restore'){const old=this.get(id);this.access(p,old);if(old.revision!==revision)throw new Error('La API cambió; actualiza antes de continuar.');if(action==='resume'){this.validate(this.owner(old),old);if(old.archived)throw new Error('Restaura primero la API.');}
    this.db.run('UPDATE _mcp_api_publications SET enabled=?,archived=?,revision=revision+1 WHERE id=?',action==='resume'?1:0,action==='archive'?1:action==='restore'?0:old.archived?1:0,id);this.closeStreams(id);return this.get(id);}
  private owner(pub:ApiPublication){const owner=pub.ownerId==='root'?ROOT_ADMIN_PRINCIPAL:this.auth.getPrincipalById(pub.ownerId);if(!owner)fail(503,'ApiUnavailable');try{this.access(owner,pub);}catch{fail(503,'ApiUnavailable');}return owner;}
  keys(p:AuthPrincipal,id:string){this.access(p,this.get(id));return this.db.all<ApiKey>('SELECT * FROM _mcp_api_keys WHERE publication_id=? ORDER BY created_at',id).map(({token_hash:_,scopes_json,...key})=>({...key,scopes:JSON.parse(scopes_json),enabled:Boolean(key.enabled)}));}
  issueKey(p:AuthPrincipal,input:z.infer<typeof ApiKeyInputSchema>){const pub=this.get(input.publicationId);this.access(p,pub);const userId=input.userId??p.id;const user=userId==='root'&&p.isRootAdmin?ROOT_ADMIN_PRINCIPAL:this.auth.getPrincipalById(userId);if(!user)throw new Error('La identidad destino no está activa.');
    if(Date.parse(input.expiresAt)<=Date.now())throw new Error('La caducidad debe ser futura.');
    for(const scope of input.scopes){const r=pub.resources.find(r=>r.name===scope.resource);if(!r||scope.operations.some(op=>!r.operations.includes(op)))throw new Error('El alcance excede la publicación.');for(const op of scope.operations){assertPermission(user,op as PermissionAction,this.scope(r));assertPermission(user,'read',this.scope(r));}}
    const secret=API_KEY_PREFIX+randomBytes(32).toString('base64url'),id='ak_'+randomUUID().replaceAll('-','');this.db.run('INSERT INTO _mcp_api_keys VALUES(?,?,?,?,?,?,?,?,1,?)',id,pub.id,userId,input.name,hash(secret),secret.slice(0,14),JSON.stringify(input.scopes),input.expiresAt,new Date().toISOString());
    return{key:this.keys(p,pub.id).find(k=>k.id===id)!,secret};
  }
  revokeKey(p:AuthPrincipal,id:string){const key=this.db.get<ApiKey>('SELECT * FROM _mcp_api_keys WHERE id=?',id);if(!key)throw new Error('Clave inexistente.');this.access(p,this.get(key.publication_id));this.db.run('UPDATE _mcp_api_keys SET enabled=0 WHERE id=?',id);for(const s of this.streams)if(s.keyId===id)s.close();return{revoked:true,id};}
  private credential(token:string|undefined,resolve:IdentityResolver):Credential|null{
    if(!token)return null;
    if(token.startsWith(API_KEY_PREFIX)){const key=this.db.get<ApiKey>('SELECT * FROM _mcp_api_keys WHERE token_hash=?',hash(token));if(!key||!key.enabled||Date.parse(key.expires_at)<=Date.now())fail(401,'Unauthorized');const identity=key.user_id==='root'?ROOT_ADMIN_PRINCIPAL:this.auth.getPrincipalById(key.user_id);if(!identity)fail(401,'Unauthorized');return{identity,key};}
    const identity=resolve(token);if(!identity)fail(401,'Unauthorized');return{identity};
  }
  private authorize(pub:ApiPublication,r:ApiResource,op:Operation,credential:Credential|null){const meta=this.meta(r);if([...r.readFields,...r.writeFields].some(f=>!meta.fields.has(f)||meta.fields.get(f)?.type==='blob')||r.writeFields.some(f=>meta.fields.get(f)?.virtual))fail(503,'SchemaChanged');const owner=this.owner(pub);if(!pub.enabled||pub.archived)fail(503,'ApiUnavailable');if(!r.operations.includes(op))fail(405,'MethodNotAllowed');
    if(credential?.key){if(credential.key.publication_id!==pub.id)fail(403,'Forbidden');const scopes=scopesSchema.parse(JSON.parse(credential.key.scopes_json));if(!scopes.some(s=>s.resource===r.name&&s.operations.includes(op)))fail(403,'Forbidden');}
    if(!credential&&pub.authMode!=='public_read')fail(401,'Unauthorized');const p=credential?.identity??owner;assertPermission(p,op as PermissionAction,this.scope(r));assertPermission(p,'read',this.scope(r));return p;
  }
  private project(row:Record<string,unknown>,r:ApiResource){const m=this.meta(r);return Object.fromEntries([...new Set([m.pk,...r.readFields])].map(f=>[f,row[f]??null]));}
  private readOne(r:ApiResource,id:string){return r.kind==='airtable'?this.at.getRecord(r.baseId,r.table,id):this.store.getRecord(r.table,id);}
  private visible(r:ApiResource,row:Record<string,unknown>|null){return Boolean(row&&matchesAllFilters(row,r.filters));}
  private spec(pub:ApiPublication,origin:string){
    const paths:Record<string,unknown>={},schemas:Record<string,unknown>={};
    for(const r of pub.resources){const m=this.meta(r),properties:Record<string,unknown>={};for(const field of [...new Set([m.pk,...r.readFields])]){const def=m.fields.get(field)!;const type=['integer'].includes(def.type)?'integer':['number','currency','percent','rating','REAL','INTEGER'].includes(def.type)?'number':def.type==='checkbox'?'boolean':['json','lookup','rollup','formula'].includes(def.type)?undefined: ['multi_select'].includes(def.type)||def.type==='link'&&def.options?.multiple?'array':'string';properties[field]=type?{type:[type,'null'],...(type==='array'?{items:{type:'string'}}:{})}:{};}
      schemas[r.name]={type:'object',properties,additionalProperties:false};const ref={$ref:'#/components/schemas/'+r.name};const response={description:'Resultado JSON limitado por la publicación y los permisos.',content:{'application/json':{schema:ref}}};
      const list:Record<string,unknown>={},item:Record<string,unknown>={};
      if(r.operations.includes('read')){list.get={summary:'Listar '+r.name,parameters:[{name:'limit',in:'query',schema:{type:'integer',minimum:1,maximum:r.maxPageSize}},{name:'offset',in:'query',schema:{type:'integer',minimum:0}},{name:'filter',in:'query',schema:{type:'array',items:{type:'string'}},description:'campo:operador:valor; solo campos publicados'},{name:'sort',in:'query',schema:{type:'string'}}],responses:{'200':{description:'Página',content:{'application/json':{schema:{type:'object',properties:{rows:{type:'array',items:ref},total:{type:'integer'},limit:{type:'integer'},offset:{type:'integer'},cursor:{type:'string'}}}}}},'401':{description:'Sin autenticación'},'403':{description:'Sin permiso'}}};item.get={responses:{'200':response,'404':{description:'Registro no visible'}}};}
      const writeProperties=Object.fromEntries(r.writeFields.map(f=>[f,properties[f]??{}]));const body={required:true,content:{'application/json':{schema:{type:'object',properties:writeProperties,additionalProperties:false}}}};
      if(r.operations.includes('create'))list.post={requestBody:body,responses:{'201':response,'403':{description:'Sin permiso'}}};if(r.operations.includes('update'))item.patch={requestBody:body,responses:{'200':response,'403':{description:'Sin permiso'}}};if(r.operations.includes('delete'))item.delete={responses:{'200':{description:'Eliminado con respaldo en la papelera'},'403':{description:'Sin permiso'}}};
      if(Object.keys(list).length)paths['/'+r.name]=list;if(Object.keys(item).length)paths['/'+r.name+'/{id}']={parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],...item};if(r.operations.includes('events'))paths['/'+r.name+'/stream']={get:{summary:'Eventos SSE por push; no sondeo',responses:{'200':{description:'ready, record, removed, invalidate, truncated y heartbeat',content:{'text/event-stream':{schema:{type:'string'}}}}}}};
    }
    return{openapi:'3.1.0',info:{title:pub.title,version:String(pub.revision)},servers:[{url:origin+PUBLISHED_API_PREFIX+pub.slug}],security:pub.authMode==='private'?[{BearerAuth:[]}]:[],paths,components:{securitySchemes:{BearerAuth:{type:'http',scheme:'bearer',description:'Clave ab_api_ restringida a esta API, o identidad RBAC/OAuth autorizada. No incluir claves privadas en el frontend.'}},schemas}};
  }
  describe(p:AuthPrincipal,id:string,origin:string){const pub=this.get(id);this.access(p,pub);return{publication:pub,baseUrl:origin+PUBLISHED_API_PREFIX+pub.slug,openapi:this.spec(pub,origin)};}
  private closeStreams(id:string){for(const s of this.streams)if(s.publicationId===id)s.close();}
  async handle(request:Request,resolve:IdentityResolver):Promise<Response>{
    let cors:string|undefined;
    try{
      const url=new URL(request.url),parts=url.pathname.slice(PUBLISHED_API_PREFIX.length).split('/').filter(Boolean).map(decodeURIComponent);const pub=this.bySlug(parts[0]??'');if(!pub)fail(404,'NotFound');
      const origin=request.headers.get('origin');if(origin){if(origin!==url.origin&&!pub.allowedOrigins.includes(origin))fail(403,'OriginNotAllowed');cors=origin;}
      const finish=(r:Response)=>{if(cors){r.headers.set('access-control-allow-origin',cors);r.headers.set('vary','Origin');r.headers.set('access-control-expose-headers','Content-Type');}return r;};
      if(request.method==='OPTIONS'){this.owner(pub);if(!pub.enabled||pub.archived)fail(503,'ApiUnavailable');return finish(new Response(null,{status:204,headers:{'access-control-allow-methods':'GET, POST, PATCH, DELETE, OPTIONS','access-control-allow-headers':'Authorization, Content-Type, Last-Event-ID','access-control-max-age':'600'}}));}
      const auth=request.headers.get('authorization'),token=auth?/^Bearer\s+(.+)$/i.exec(auth)?.[1]:undefined;if(auth&&!token)fail(401,'Unauthorized');const credential=this.credential(token,resolve);this.owner(pub);if(!pub.enabled||pub.archived)fail(503,'ApiUnavailable');if(!credential&&pub.authMode==='private')fail(401,'Unauthorized');
      if(parts.length===1||parts.length===2&&parts[1]==='openapi.json'){
        if(request.method!=='GET')fail(405,'MethodNotAllowed');if(credential?.key&&credential.key.publication_id!==pub.id)fail(403,'Forbidden');
        const visibleResources=pub.resources.map(r=>({...r,operations:r.operations.filter(op=>{try{this.authorize(pub,r,op,credential);return true;}catch{return false;}})})).filter(r=>r.operations.length);
        if(!visibleResources.length)fail(403,'Forbidden');const visible={...pub,resources:visibleResources};
        return finish(json(parts.length===1?{title:pub.title,resources:visible.resources.map(r=>({name:r.name,operations:r.operations})),openapi:url.origin+PUBLISHED_API_PREFIX+pub.slug+'/openapi.json'}:this.spec(visible,url.origin)));
      }
      const r=pub.resources.find(r=>r.name===parts[1]);if(!r||parts.length>3)fail(404,'NotFound');const m=this.meta(r);const operation:Operation=parts[2]==='stream'?'events':request.method==='GET'?'read':request.method==='POST'?'create':request.method==='PATCH'?'update':request.method==='DELETE'?'delete':fail(405,'MethodNotAllowed');
      const p=this.authorize(pub,r,operation,credential);
      if(parts[2]==='stream'){if(request.method!=='GET')fail(405,'MethodNotAllowed');return finish(this.stream(request,pub,r,token,resolve));}
      const id=parts[2];if((operation==='create'&&id)||(['update','delete'].includes(operation)&&!id))fail(405,'MethodNotAllowed');
      if(operation==='read')return finish(runWithPrincipal(p,()=>this.store.withTransaction(()=>{
        if(id){const row=this.readOne(r,id);if(!this.visible(r,row))fail(404,'NotFound');return json({record:this.project(row!,r)});}
        const allowed=new Set([m.pk,...r.readFields]);for(const key of url.searchParams.keys())if(!['limit','offset','filter','filters','sort','fields'].includes(key))fail(400,'InvalidQuery');const filters=parseApiFilters(url),sorts=parseApiSorts(url);if(filters.some(f=>!allowed.has(f.column))||sorts.some(s=>!allowed.has(s.column)))fail(400,'FieldNotPublished');
        const selection=url.searchParams.get('fields')?.split(',');if(selection?.some(f=>!allowed.has(f)))fail(400,'FieldNotPublished');const page=parsePagination(url);const limit=Math.min(page.limit,r.maxPageSize);
        const result=r.kind==='airtable'?this.at.readRecords(r.baseId,r.table,{filters:[...r.filters,...filters],sorts,limit,offset:page.offset}):this.store.readRecords(r.table,{filters:[...r.filters,...filters],orderBy:sorts,limit,offset:page.offset});
        return json({...result,rows:result.rows.map(row=>this.project(row,selection?{...r,readFields:selection}:r)),cursor:this.store.encodeEventCursor(this.store.getLatestSeq(),this.cursorContext(pub,r,token,p))});
      })));
      if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')&&operation!=='delete')fail(415,'JsonRequired');
      const data=operation==='delete'?{}:await readApiJsonBody(request);if(Object.keys(data).some(f=>!r.writeFields.includes(f)||(operation==='update'&&f===m.pk)))fail(400,'FieldNotWritable');
      if(r.kind==='sqlite')for(const [field,value]of Object.entries(data)){const def=m.fields.get(field)!;if(value===null){if(def.required)fail(400,'InvalidValue');continue;}if(def.type==='integer'?typeof value!=='number'||!Number.isSafeInteger(value):def.type==='number'?typeof value!=='number'||!Number.isFinite(value):typeof value!=='string')fail(400,'InvalidValue');}
      // Recheck revocation and configuration after awaiting the body, before opening the transaction.
      const fresh=this.get(pub.id);if(fresh.revision!==pub.revision)fail(409,'ConfigurationChanged');const actor=this.authorize(fresh,r,operation,this.credential(token,resolve));
      return finish(runWithPrincipal(actor,()=>this.store.withTransaction(()=>{
        if(id&&!this.visible(r,this.readOne(r,id)))fail(404,'NotFound');
        if(operation==='delete'){if(r.kind==='airtable')this.at.deleteRecord(r.baseId,r.table,id!);else this.store.deleteRecords(r.table,{id:id!,idColumn:m.pk});return json({deleted:true,recoverable:true});}
        const row=operation==='create'?(r.kind==='airtable'?this.at.createRecord(r.baseId,r.table,data).row:this.store.createRecord(r.table,data).row):(r.kind==='airtable'?this.at.updateRecord(r.baseId,r.table,id!,data).row:this.store.updateRecords(r.table,{id:id!,idColumn:m.pk,data}).rows[0]);
        if(!this.visible(r,row))fail(403,'RowOutsidePublication');return json({record:this.project(row,r)},operation==='create'?201:200);
      })));
    }catch(error){const status=error instanceof HttpError||error instanceof ApiHttpError?error.status:error instanceof TooManyStreamListenersError?429:error instanceof Error&&error.message.startsWith('Permiso denegado:')?403:error instanceof Error&&/unique constraint|revierte|administrados/.test(error.message)?409:error instanceof z.ZodError||error instanceof Error&&/Filtro|parámetro|JSON|columna|campo|Column|field|valor|Value|cursor/i.test(error.message)?400:503;
      const response=json({error:error instanceof HttpError?error.code:status===403?'Forbidden':status===409?'Conflict':status===400?'InvalidRequest':'ApiUnavailable'},status);if(cors){response.headers.set('access-control-allow-origin',cors);response.headers.set('vary','Origin');}if(status===401)response.headers.set('www-authenticate','Bearer');return response;
    }
  }
  private cursorContext(pub:ApiPublication,r:ApiResource,token:string|undefined,principal:AuthPrincipal){return{principal,table:this.meta(r).physical,cursorScope:JSON.stringify([pub.id,pub.revision,r.name,token?hash(token):'public',r.filters])};}
  private stream(request:Request,pub:ApiPublication,r:ApiResource,token:string|undefined,resolve:IdentityResolver){
    const m=this.meta(r),encoder=new TextEncoder();let output:BoundedSseQueue|undefined;let close=()=>{};let last=request.headers.get('last-event-id')??new URL(request.url).searchParams.get('cursor');const cursorContext=this.cursorContext(pub,r,token,this.authorize(pub,r,'events',this.credential(token,resolve)));let seq=last?this.store.decodeEventCursor(last,cursorContext):this.store.getLatestSeq();
    let receiveRef:(event:EventOccurrence)=>void=()=>{};
    const stop=this.hub.addStreamListener({table:m.physical,operations:['create','update','delete'],filters:[],matchTarget:'any'},event=>receiveRef(event));
    const body=new ReadableStream<Uint8Array>({start:controller=>{
      let closed=false;let timer:ReturnType<typeof setInterval>|undefined;let unsubscribe=stop;
      const entry={publicationId:pub.id,keyId:token?.startsWith(API_KEY_PREFIX)?this.credential(token,resolve)?.key?.id:undefined,close:()=>close()};
      close=()=>{if(closed)return;closed=true;if(timer)clearInterval(timer);unsubscribe();this.streams.delete(entry);request.signal.removeEventListener('abort',close);try{output?.close();}catch{}};
      const send=(event:string,data:unknown,id?:string)=>{if(closed)return;output!.write(encoder.encode((id?'id: '+id+'\n':'')+'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n'));};
      const authorize=()=>{const current=this.get(pub.id);if(current.revision!==pub.revision)fail(403,'ApiChanged');return this.authorize(current,r,'events',this.credential(token,resolve));};
      output=new BoundedSseQueue(controller,()=>{try{authorize();return true;}catch{return false;}},()=>close(),4*1024*1024);
      const receive=(event:EventOccurrence)=>{const next=decodeCursor(event.cursor);if(next<=seq||closed)return;seq=next;
        try{const p=authorize(),before=this.visible(r,event.data.before),after=this.visible(r,event.data.after);if(!before&&!after)return;
          const cursor=this.store.encodeEventCursor(next,cursorContext);
          if(!after)send('removed',{resource:r.name,id:event.data.rowId},cursor);
          else{const record=runWithPrincipal(p,()=>this.readOne(r,event.data.rowId));if(!this.visible(r,record))return;const data={resource:r.name,operation:event.data.operation,record:this.project(record!,r)};if(JSON.stringify(data).length>65536)send('invalidate',{resource:r.name},cursor);else send('record',data,cursor);}
        }catch{output?.abort();}
      };
      try{receiveRef=receive;this.streams.add(entry);send('ready',{resource:r.name,cursor:this.store.encodeEventCursor(seq,cursorContext)},this.store.encodeEventCursor(seq,cursorContext));
        if(last){let replayCursor=last;for(let batch=0;batch<10;batch++){const replay=this.store.pollEvents({...cursorContext,cursor:replayCursor,limit:200});for(const event of replay.occurrences)receive(event);seq=this.store.decodeEventCursor(replay.cursor,cursorContext);if(!replay.hasMore||replay.cursor===replayCursor)break;replayCursor=replay.cursor;if(batch===9){send('truncated',{resource:r.name,cursor:replayCursor},replayCursor);close();return;}}}
        timer=setInterval(()=>{try{authorize();send('heartbeat',{});}catch{output?.abort();}},15000);(timer as unknown as {unref?:()=>void}).unref?.();request.signal.addEventListener('abort',close,{once:true});
      }catch{close();}
    },pull:()=>output?.pull(),cancel:()=>{output?.cancel();close();}},{highWaterMark:0});return new Response(body,{headers:{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no'}});
  }
}
