import { DEFAULT_UI_TIME_ZONE } from './uiTimeZone.js';
import * as z from 'zod/v4';
import type {McpServer} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import type {EventHub} from '../events/eventHub.js';
import {assertPermission,type AuthPrincipal} from '../auth/authTypes.js';
const Text=z.string().trim().min(1).max(100);
const Format=z.enum(['auto','text','long_text','number','currency','percent','date','datetime','badge','tags','boolean','email','url','phone','rating','json','link']);
const FieldStyle=z.object({label:Text.optional(),format:Format.optional(),hidden:z.boolean().optional(),description:z.string().max(300).optional(),currency:z.string().regex(/^[A-Z]{3}$/).optional(),decimals:z.number().int().min(0).max(6).optional(),percentScale:z.enum(['points','fraction']).optional(),colors:z.record(z.string().max(100),z.enum(['green','amber','red','blue','slate'])).optional(),fullWidth:z.boolean().optional()}).strict();
export const RecordUiConfig=z.object({titleField:z.string().min(1).nullable().optional(),subtitleField:z.string().min(1).nullable().optional(),badgeFields:z.array(z.string()).max(5).optional(),highlights:z.array(z.string()).max(4).optional(),sections:z.array(z.object({title:Text,fields:z.array(z.string()).max(80)}).strict()).max(12).optional(),fields:z.record(z.string().min(1),FieldStyle).optional(),accent:z.enum(['teal','blue','violet','orange']).optional(),density:z.enum(['comfortable','compact']).optional(),locale:z.string().min(2).max(30).optional(),timeZone:z.string().max(80).optional(),showTechnicalFields:z.boolean().optional(),hideEmpty:z.boolean().optional()}).strict();
type Config=z.infer<typeof RecordUiConfig>;
const humanize=(name:string)=>{const s=name.replace(/[_-]+/g,' ');return s.charAt(0).toLocaleUpperCase('es')+s.slice(1);};
function ensure(store:SqliteStoreCore){store.getDriver().exec('CREATE TABLE IF NOT EXISTS _mcp_record_ui (table_name TEXT PRIMARY KEY,config_json TEXT NOT NULL,updated_at TEXT NOT NULL)');}
function saved(store:SqliteStoreCore,table:string):Config{ensure(store);const r=store.getDriver().get<{config_json:string}>('SELECT config_json FROM _mcp_record_ui WHERE table_name=?',table);return r?RecordUiConfig.parse(JSON.parse(r.config_json)):{};}
export function recordSchema(store:SqliteStoreCore,at:AirtableEngine|undefined,table:string){
 const info=at?.findTableByPhysicalName(table);const rich=info&&at?at.getTable(info.baseId,info.tableSlug):undefined;
 const columns=store.describeTable(table).columns;
 const names=[...(rich?.fields.map(f=>f.name)??[]),...columns.map(c=>c.name)];
 return {primaryField:rich?.primaryField,fields:[...new Set(names)].map(name=>{
  const f=rich?.fields.find(f=>f.name===name),c=columns.find(c=>c.name===name);
  const type=f?.type??(/_at$/.test(name)?'datetime':/INT|REAL|NUM|DEC|DOUBLE|FLOAT/.test(c?.type??'')?'number':'text');
  return {name,label:humanize(name),type,options:f?.options??{},description:f?.description,readOnly:['formula','lookup','rollup'].includes(type),technical:['id','created_at','updated_at'].includes(name)||(c?.pk??0)>0};
 })};
}
export function getRecordPresentation(store:SqliteStoreCore,at:AirtableEngine|undefined,table:string,row:Record<string,unknown>){
 const schema=recordSchema(store,at,table),config=saved(store,table),allowed=new Set(Object.keys(row));
 const fields=schema.fields.filter(f=>allowed.has(f.name)).map(f=>({...f,...config.fields?.[f.name]}));
 const available=(key:string|undefined|null):key is string=>Boolean(key&&allowed.has(key)&&!config.fields?.[key]?.hidden);
 const visible=fields.filter(f=>!f.hidden&&!f.technical);
 const titleField=available(config.titleField)?config.titleField:available(schema.primaryField)?schema.primaryField:visible.find(f=>f.type==='text')?.name;
 const badgeFields=(config.badgeFields??visible.filter(f=>['single_select','multi_select','checkbox'].includes(f.type)||/^(estado|status|situacion)$/.test(f.name)).map(f=>f.name)).filter(available).slice(0,5);
 const highlights=(config.highlights??visible.filter(f=>['currency','percent','rating','number'].includes(f.type)).map(f=>f.name)).filter(k=>available(k)&&k!==titleField&&!badgeFields.includes(k)).slice(0,4);
 return {fields,layout:{...config,fields:undefined,titleField:available(titleField)?titleField:undefined,subtitleField:available(config.subtitleField)?config.subtitleField:undefined,badgeFields,highlights,sections:config.sections?.map(s=>({...s,fields:s.fields.filter(available)})).filter(s=>s.fields.length),accent:config.accent??'teal',density:config.density??'comfortable',locale:config.locale??'es-MX',timeZone:config.timeZone??DEFAULT_UI_TIME_ZONE,hideEmpty:config.hideEmpty??true,showTechnicalFields:config.showTechnicalFields??false}};
}
const result=(o:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(o)}],structuredContent:o});
export function attachRecordPresentation(mcp:McpServer,store:SqliteStoreCore,hub:EventHub,principal:()=>AuthPrincipal,at?:AirtableEngine){
 ensure(store);
 mcp.registerTool('record_ui_get',{title:'Consultar diseño de fichas',description:'Devuelve tipos de campo y diseño visual de fichas individuales para una tabla física. Consulta antes de personalizar.',inputSchema:z.object({table:z.string().min(1)}),annotations:{readOnlyHint:true,destructiveHint:false}},async({table})=>{assertPermission(principal(),'read',{physicalTable:table});return result({table,...recordSchema(store,at,table),config:saved(store,table),supportedFormats:Format.options});});
 mcp.registerTool('record_ui_configure',{title:'Personalizar diseño de fichas',description:'Guarda cambios de UI sin código ni cambios de datos: título/subtítulo, etiquetas, estados, métricas, secciones y orden, campos ocultos, formatos (moneda, fechas, enlaces), color y densidad. Requiere permiso de esquema. config es un parche: propiedades y campos omitidos se conservan; arrays reemplazan el orden. reset=true vuelve al diseño automático. Abrir de nuevo o Actualizar muestra el diseño.',inputSchema:z.object({table:z.string().min(1),config:RecordUiConfig,reset:z.boolean().default(false)}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},async({table,config,reset})=>{
  assertPermission(principal(),'schema',{physicalTable:table});const schema=recordSchema(store,at,table),names=new Set(schema.fields.map(f=>f.name));const previous=reset?{}:saved(store,table);
  const next:Config=RecordUiConfig.parse({...previous,...config,fields:{...previous.fields,...config.fields}});
  const refs=[next.titleField,next.subtitleField,...(next.badgeFields??[]),...(next.highlights??[]),...Object.keys(next.fields??{}),...(next.sections??[]).flatMap(s=>s.fields)].filter((v):v is string=>typeof v==='string');
  if(refs.some(n=>!names.has(n)))throw new Error('El diseño contiene un campo que no existe.');
  new Intl.NumberFormat(next.locale??'es-MX');new Intl.DateTimeFormat(next.locale??'es-MX',next.timeZone?{timeZone:next.timeZone}:{});
  for(const f of Object.values(next.fields??{}))if(f.currency)new Intl.NumberFormat(next.locale??'es-MX',{style:'currency',currency:f.currency});
  store.getDriver().run('INSERT INTO _mcp_record_ui (table_name,config_json,updated_at) VALUES (?,?,?) ON CONFLICT(table_name) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at',table,JSON.stringify(next),new Date().toISOString());hub.notifyResourceUpdated(`sqlite://record-ui/${encodeURIComponent(table)}`);return result({saved:true,table,config:next,refreshRequired:true});
 });
}
