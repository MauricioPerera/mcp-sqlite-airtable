import { DEFAULT_UI_TIME_ZONE } from './uiTimeZone.js';
import * as z from 'zod/v4';
import {randomUUID,createHash} from 'node:crypto';
import type {McpServer} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import type {AirtableFieldDefinition} from '../airtable/types.js';
import {isVirtualField,validateAndSerializeFieldValue} from '../airtable/fieldEngine.js';
import {assertPermission,canPerform,type AuthPrincipal} from '../auth/authTypes.js';
import {AGENTBASE_UI_URI} from './appSurface.js';

const Text=z.string().trim().min(1).max(120);
export const FormUiConfig=z.object({createTitle:Text.optional(),editTitle:Text.optional(),description:z.string().max(500).optional(),timeZone:z.string().min(1).max(80).optional(),submitLabel:Text.optional(),columns:z.union([z.literal(1),z.literal(2)]).optional(),order:z.array(z.string()).max(100).optional(),sections:z.array(z.object({title:Text,fields:z.array(z.string()).max(100)}).strict()).max(20).optional(),fields:z.record(z.string(),z.object({label:Text.optional(),placeholder:z.string().max(200).optional(),help:z.string().max(400).optional(),fullWidth:z.boolean().optional()}).strict()).optional(),accent:z.enum(['teal','blue','violet','orange']).optional(),density:z.enum(['comfortable','compact']).optional()}).strict();
type Config=z.infer<typeof FormUiConfig>;
type Session={table:string;viewId?:string;recordId?:string|number;fields:string[];version?:unknown;principal:string;expires:number};
const version=(row:Record<string,unknown>,fields:AirtableFieldDefinition[])=>createHash('sha256').update(JSON.stringify([row.updated_at,...fields.filter(f=>!isVirtualField(f.type)).map(f=>[f.name,row[f.name]])])).digest('hex');
function ensure(store:SqliteStoreCore){store.getDriver().exec('CREATE TABLE IF NOT EXISTS _mcp_form_ui (table_name TEXT PRIMARY KEY,config_json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS _mcp_entry_forms (id TEXT PRIMARY KEY,payload TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL)');}
function saved(store:SqliteStoreCore,table:string):Config{ensure(store);const row=store.getDriver().get<{config_json:string}>('SELECT config_json FROM _mcp_form_ui WHERE table_name=?',table);return row?FormUiConfig.parse(JSON.parse(row.config_json)):{};}
const result=(o:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(o)}],structuredContent:o});
const humanize=(name:string)=>name.charAt(0).toLocaleUpperCase('es')+name.slice(1).replace(/[_-]/g,' ');
export function entryActions(at:AirtableEngine|undefined,principal:AuthPrincipal,table:string){
 const info=at?.findTableByPhysicalName(table);if(!info)return undefined;
 const scope={baseId:info.baseId,table:info.tableSlug};return {create:canPerform(principal,'create',scope),edit:canPerform(principal,'update',scope)};
}
export function attachEntryForms(mcp:McpServer,store:SqliteStoreCore,principal:()=>AuthPrincipal,at?:AirtableEngine){
 ensure(store);
 function target(table:string){const info=at?.findTableByPhysicalName(table);if(!at||!info)throw new Error('Los formularios requieren una tabla con esquema de tipos de AgentBase.');return at.getTable(info.baseId,info.tableSlug);}
 function schema(table:string){return target(table).fields.map(f=>({...f,label:humanize(f.name),readOnly:isVirtualField(f.type)}));}
 mcp.registerTool('form_ui_get',{title:'Consultar diseño de formularios de entradas',description:'Devuelve esquema y diseño de crear/editar entradas para una tabla física. Los tipos, campos obligatorios y validaciones proceden del esquema; el diseño es independiente del single y listado.',inputSchema:z.object({table:z.string().min(1)}),annotations:{readOnlyHint:true,destructiveHint:false}},async({table})=>{assertPermission(principal(),'read',{physicalTable:table});return result({table,fields:schema(table),config:saved(store,table)});});
 mcp.registerTool('form_ui_configure',{title:'Personalizar formularios de entradas',description:'Guarda diseño sin código: títulos, descripción, botón, 1/2 columnas, orden, secciones, etiquetas, ayuda, placeholders, ancho de campos, acento, densidad y timeZone (zona IANA, por defecto America/Mexico_City). Parche con arrays de reemplazo, reset para automático. No cambia tipos/validación, datos ni suscripciones. Abrir de nuevo aplica el diseño.',inputSchema:z.object({table:z.string().min(1),config:FormUiConfig,reset:z.boolean().default(false)}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},async({table,config,reset})=>{
  assertPermission(principal(),'schema',{physicalTable:table});const fields=schema(table),names=new Set(fields.filter(f=>!f.readOnly).map(f=>f.name));const prev=reset?{}:saved(store,table),next=FormUiConfig.parse({...prev,...config,fields:{...prev.fields,...config.fields}});
  const refs=[...next.order??[],...Object.keys(next.fields??{}),...(next.sections??[]).flatMap(s=>s.fields)];if(refs.some(name=>!names.has(name)))throw new Error('El diseño contiene un campo inexistente o calculado.');
  new Intl.DateTimeFormat('es-MX',{timeZone:next.timeZone??DEFAULT_UI_TIME_ZONE});
  store.getDriver().run('INSERT INTO _mcp_form_ui (table_name,config_json) VALUES (?,?) ON CONFLICT(table_name) DO UPDATE SET config_json=excluded.config_json',table,JSON.stringify(next));return result({saved:true,table,config:next,reopenRequired:true});
 });
 mcp.registerTool('agentbase_entry_form',{title:'Crear o editar una entrada',description:'Abre formulario con controles tipados y validaciones. table o viewId, no ambos; recordId para editar. No guarda hasta pulsar Guardar. Las vistas limitan campos editables y registros. Solo tablas tipadas AgentBase.',inputSchema:z.object({table:z.string().min(1).optional(),viewId:z.string().min(1).optional(),recordId:z.union([z.string().min(1),z.number().finite()]).optional()}).refine(v=>Boolean(v.table)!==Boolean(v.viewId),'Indica table o viewId.'),annotations:{readOnlyHint:false,destructiveHint:false},_meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI}},async({table,viewId,recordId})=>{
  let visible:string[]|undefined;let view;
  if(viewId){view=at?.getView(viewId);if(!view)throw new Error('Vista no encontrada.');assertPermission(principal(),'read',{baseId:view.baseId,table:view.tableSlug});table=at!.getTable(view.baseId,view.tableSlug).physicalTable;visible=view.visibleFields;}
  const spec=target(table!),scope={baseId:spec.baseId,table:spec.slug};assertPermission(principal(),'read',scope);assertPermission(principal(),recordId===undefined?'create':'update',scope);
  let row:Record<string,unknown>|null=null;
  if(recordId!==undefined){row=view?at!.readRecords(spec.baseId,spec.slug,{filters:[...view.filters,{column:'id',operator:'eq',value:recordId}],limit:1,expandLinks:false}).rows[0]??null:at!.getRecord(spec.baseId,spec.slug,recordId,{expandLinks:false});if(!row)throw new Error('Entrada no encontrada en esta tabla o vista.');}
  const writable=spec.fields.filter(f=>!isVirtualField(f.type)&&(!visible||visible.includes(f.name)));
  if(recordId===undefined&&spec.fields.some(f=>f.required&&!isVirtualField(f.type)&&f.defaultValue===undefined&&!writable.includes(f)))throw new Error('La vista oculta campos obligatorios. Crea la entrada desde la tabla completa.');
  const config=saved(store,table!),fields=writable.map(f=>({...f,label:humanize(f.name),...config.fields?.[f.name],choices:undefined as {value:string;label:string}[]|undefined}));
  for(const field of fields)if(field.type==='link'&&field.options.targetTable){
   const targetBase=field.options.targetBaseId??spec.baseId;
   if(!canPerform(principal(),'read',{baseId:targetBase,table:field.options.targetTable}))continue;
   const related=at!.getTable(targetBase,field.options.targetTable),page=at!.readRecords(targetBase,related.slug,{limit:100,expandLinks:false});
   field.choices=page.rows.map(r=>({value:String(r.id),label:String(r[related.primaryField]??r.id)}));
   let current=row?.[field.name];if(typeof current==='string'&&current.startsWith('[')){try{current=JSON.parse(current);}catch{}}
   for(const id of (Array.isArray(current)?current:current==null?[]:[current]))if(!field.choices.some(c=>c.value===String(id))){const r=at!.getRecord(targetBase,related.slug,String(id),{expandLinks:false});if(r)field.choices.push({value:String(id),label:String(r[related.primaryField]??id)});}
  }
  const token=randomUUID();const session:Session={table:table!,viewId,recordId,fields:writable.map(f=>f.name),version:row?version(row,spec.fields):undefined,principal:principal().id,expires:Date.now()+2*60*60*1000};
  store.getDriver().run('INSERT INTO _mcp_entry_forms (id,payload,created_at) VALUES (?,?,?)',token,JSON.stringify(session),new Date().toISOString());
  const values=Object.fromEntries(fields.map(f=>[f.name,row?row[f.name]:f.defaultValue??(f.type==='checkbox'?false:null)]));
  return result({entryForm:{token,table,viewId,recordId,mode:recordId===undefined?'create':'edit',collectionTitle:spec.name,fields,values,layout:{...config,fields:undefined,columns:config.columns??2,timeZone:config.timeZone??DEFAULT_UI_TIME_ZONE,accent:config.accent??'teal',density:config.density??'comfortable'}}});
 });
 mcp.registerTool('agentbase_submit_entry',{title:'Guardar entrada del formulario',description:'Valida y guarda un formulario abierto. Envía token y data; para editar solo campos cambiados. Una misma sesión no duplica creaciones. Revalida permisos, campos de la vista y versión; los errores conservan el borrador.',inputSchema:z.object({token:z.string().uuid(),data:z.record(z.string(),z.unknown())}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},async({token,data})=>{
  const entry=store.getDriver().get<{payload:string;result_json:string|null}>('SELECT payload,result_json FROM _mcp_entry_forms WHERE id=?',token);if(!entry)throw new Error('El formulario no existe. Abre uno nuevo.');const session=JSON.parse(entry.payload) as Session;
  if(session.principal!==principal().id)throw new Error('El formulario pertenece a otro usuario.');const spec=target(session.table),scope={baseId:spec.baseId,table:spec.slug};assertPermission(principal(),'read',scope);assertPermission(principal(),session.recordId===undefined?'create':'update',scope);
  if(entry.result_json)return result(JSON.parse(entry.result_json));if(Date.now()>session.expires)return result({validationErrors:{_form:'El formulario venció. Abre uno nuevo; los datos todavía no se guardaron.'}});
  const view=session.viewId?at!.getView(session.viewId):undefined;if(session.viewId&&(!view||view.baseId!==spec.baseId||view.tableSlug!==spec.slug))throw new Error('La vista cambió. Abre de nuevo el formulario.');
  const fields=spec.fields.filter(f=>!isVirtualField(f.type)&&session.fields.includes(f.name)&&(!view?.visibleFields||view.visibleFields.includes(f.name))),errors:Record<string,string>={};const values:Record<string,unknown>={};
  for(const name of Object.keys(data))if(!fields.some(f=>f.name===name))errors[name]='Este campo ya no es editable. Abre de nuevo el formulario.';
  for(const field of fields){
   const present=Object.hasOwn(data,field.name);if(!present&&session.recordId!==undefined)continue;
   const value=present?data[field.name]:field.defaultValue;
   if((value===undefined||value===null||typeof value==='string'&&!value.trim()||Array.isArray(value)&&!value.length)&&field.required){errors[field.name]='Completa este campo obligatorio.';continue;}
   if(value===undefined)continue;
   try{
    if(field.type==='url'&&value!==null){const url=new URL(String(value));if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw new Error('Usa una dirección HTTP o HTTPS sin credenciales.');}
    validateAndSerializeFieldValue(field,value,(table,id,targetBaseId)=>{const base=targetBaseId??spec.baseId;assertPermission(principal(),'read',{baseId:base,table});return Boolean(at!.getRecord(base,table,id,{expandLinks:false}));});values[field.name]=value;
   }catch(error){errors[field.name]=error instanceof Error?error.message:'Valor inválido.';}
  }
  if(Object.keys(errors).length)return result({validationErrors:errors});
  try{return store.withTransaction(()=>{
   if(session.recordId!==undefined){const row=at!.getRecord(spec.baseId,spec.slug,session.recordId,{expandLinks:false});if(!row||version(row,spec.fields)!==session.version)return result({validationErrors:{_form:'Otra persona modificó o eliminó esta entrada. Abre de nuevo para evitar sobrescribir sus cambios.'}});
    if(view&&!at!.readRecords(spec.baseId,spec.slug,{filters:[...view.filters,{column:'id',operator:'eq',value:session.recordId}],limit:1,expandLinks:false}).rows.length)return result({validationErrors:{_form:'La entrada ya no pertenece a esta vista. Abre de nuevo el listado.'}});
   }
   const row=session.recordId===undefined?at!.createRecord(spec.baseId,spec.slug,values,{expandLinks:false}).row:Object.keys(values).length?at!.updateRecord(spec.baseId,spec.slug,session.recordId,values,{expandLinks:false}).row:at!.getRecord(spec.baseId,spec.slug,session.recordId,{expandLinks:false})!;
   const output={entrySaved:true,created:session.recordId===undefined,table:session.table,viewId:session.viewId,recordId:row.id};store.getDriver().run('UPDATE _mcp_entry_forms SET result_json=? WHERE id=?',JSON.stringify(output),token);return result(output);
  });}catch(error){return result({validationErrors:{_form:error instanceof Error?error.message:'No se pudo guardar la entrada.'}});}
 });
}
