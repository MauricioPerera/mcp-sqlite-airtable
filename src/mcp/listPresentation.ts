import {TABLE_ICONS} from './tableIconCatalog.js';
import {Visualization,resolveVisualization} from './visualization.js';
import { QueryControls } from './listQueryConfig.js';
import { validateQueryFilter } from './listQueries.js';
import { DEFAULT_UI_TIME_ZONE } from './uiTimeZone.js';
import * as z from 'zod/v4';
import type {McpServer} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import type {EventHub} from '../events/eventHub.js';
import {assertPermission,type AuthPrincipal} from '../auth/authTypes.js';
import {RecordUiConfig,recordSchema} from './recordPresentation.js';

export const ListUiConfig=RecordUiConfig.omit({sections:true}).extend({
 icon:z.enum(TABLE_ICONS.map(choice=>choice.id)).optional(),
 queryControls:QueryControls.optional(),
 visualization:Visualization.optional(),
 mode:z.enum(['auto','table','cards']).optional(),
 columns:z.array(z.string().min(1)).max(80).optional(),
 maxCardFields:z.number().int().min(1).max(20).optional(),
}).strict();
type Config=z.infer<typeof ListUiConfig>;
function ensure(store:SqliteStoreCore){store.getDriver().exec('CREATE TABLE IF NOT EXISTS _mcp_list_ui (table_name TEXT PRIMARY KEY,config_json TEXT NOT NULL,updated_at TEXT NOT NULL)');}
export function getListUiConfig(store:SqliteStoreCore,table:string):Config{ensure(store);const row=store.getDriver().get<{config_json:string}>('SELECT config_json FROM _mcp_list_ui WHERE table_name=?',table);return row?ListUiConfig.parse(JSON.parse(row.config_json)):{};}
export function getListPresentation(store:SqliteStoreCore,at:AirtableEngine|undefined,table:string,rows:Record<string,unknown>[]){
 const schema=recordSchema(store,at,table),config=getListUiConfig(store,table),allowed=new Set(rows.flatMap(row=>Object.keys(row)));
 const fields=schema.fields.filter(f=>allowed.has(f.name)).map(f=>({...f,...config.fields?.[f.name]}));
 const visible=fields.filter(f=>!f.hidden&&(!f.technical||config.showTechnicalFields));
 const available=(name:string|undefined|null):name is string=>Boolean(name&&visible.some(f=>f.name===name));
 const titleField=available(config.titleField)?config.titleField:available(schema.primaryField)?schema.primaryField:visible.find(f=>f.type==='text')?.name;
 const badges=(config.badgeFields??visible.filter(f=>f.type==='single_select'||/^(estado|status|situacion)$/.test(f.name)).map(f=>f.name)).filter(available);
 const highlights=(config.highlights??visible.filter(f=>['currency','percent','number','rating'].includes(f.type)).map(f=>f.name)).filter(available);
 return {fields,layout:{...config,fields:undefined,columns:(config.columns??visible.map(f=>f.name)).filter(available),titleField,subtitleField:available(config.subtitleField)?config.subtitleField:undefined,badgeFields:badges,highlights,accent:config.accent??'teal',density:config.density??'comfortable',locale:config.locale??'es-MX',timeZone:config.timeZone??DEFAULT_UI_TIME_ZONE,hideEmpty:config.hideEmpty??true,showTechnicalFields:config.showTechnicalFields??false,maxCardFields:config.maxCardFields??6,mode:config.mode??'auto'}};
}
const result=(o:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(o)}],structuredContent:o});
export function attachListPresentation(mcp:McpServer,store:SqliteStoreCore,hub:EventHub,principal:()=>AuthPrincipal,at?:AirtableEngine){
 ensure(store);
 mcp.registerTool('list_ui_get',{title:'Consultar diseño del listado',description:'Consulta tipos y configuración visual del listado de una tabla física, independiente de las fichas single. Inspeccionar antes de personalizar.',inputSchema:z.object({table:z.string().min(1)}),annotations:{readOnlyHint:true,destructiveHint:false}},async({table})=>{assertPermission(principal(),'read',{physicalTable:table});return result({table,...recordSchema(store,at,table),icons:TABLE_ICONS,config:getListUiConfig(store,table)});});
 mcp.registerTool('list_ui_configure',{title:'Personalizar diseño del listado',description:'Guarda diseño sin código: icon (identificador Lucide de la tabla; table restaura el predeterminado), mode auto/table/cards y visualization {type:table/cards/kanban/bar/donut/calendar,groupBy,metric:count/sum/avg/min/max,valueField,dateField,titleField,month}, columns (orden y selección), título, subtítulo, insignias, destacados, formatos/etiquetas por campo, moneda, densidad, color y maxCardFields. queryControls permite habilitar búsqueda/filtros/orden, searchFields/filterFields/sortFields, searchPlaceholder, defaultFilters (field/operator/value), defaultSort (field/direction) y pageSize 1..100. Cambia controles y consultas iniciales sin modificar la definición de vistas guardadas. Configuración por tabla, independiente del single. No cambia datos, filtros, orden de registros ni suscripciones; las columnas ocultas por una vista siguen excluidas. Parche: conserva propiedades y campos omitidos; arrays reemplazan. reset=true restaura automático. Abrir o Actualizar aplica cambios.',inputSchema:z.object({table:z.string().min(1),config:ListUiConfig,reset:z.boolean().default(false)}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},async({table,config,reset})=>{
  assertPermission(principal(),'schema',{physicalTable:table});const schema=recordSchema(store,at,table),names=new Set(schema.fields.map(f=>f.name));const current=getListUiConfig(store,table),previous=reset?{}:current;
  const next=ListUiConfig.parse({...previous,...config,fields:{...previous.fields,...config.fields},queryControls:{...previous.queryControls,...config.queryControls}});
  const refs=[next.titleField,next.subtitleField,...next.columns??[],...next.badgeFields??[],...next.highlights??[],...Object.keys(next.fields??{}),...(next.queryControls?.searchFields??[]),...(next.queryControls?.filterFields??[]),...(next.queryControls?.sortFields??[]),...(next.queryControls?.defaultFilters??[]).map(f=>f.field),...(next.queryControls?.defaultSort??[]).map(f=>f.field)].filter((v):v is string=>typeof v==='string');
  if(refs.some(name=>!names.has(name)))throw new Error('El diseño contiene un campo que no existe.');
  if(next.visualization)resolveVisualization(next.visualization,schema.fields.filter(f=>!next.fields?.[f.name]?.hidden&&(!next.columns||next.columns.includes(f.name))),next.timeZone??DEFAULT_UI_TIME_ZONE);
  for(const filter of next.queryControls?.defaultFilters??[])validateQueryFilter(filter,schema.fields.find(f=>f.name===filter.field)!);
  new Intl.NumberFormat(next.locale??'es-MX');new Intl.DateTimeFormat(next.locale??'es-MX',next.timeZone?{timeZone:next.timeZone}:{});
  for(const field of Object.values(next.fields??{}))if(field.currency)new Intl.NumberFormat(next.locale??'es-MX',{style:'currency',currency:field.currency});
  store.getDriver().run('INSERT INTO _mcp_list_ui (table_name,config_json,updated_at) VALUES (?,?,?) ON CONFLICT(table_name) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at',table,JSON.stringify(next),new Date().toISOString());
  hub.notifyResourceUpdated(`sqlite://list-ui/${encodeURIComponent(table)}`);
  if((current.icon??'table')!==(next.icon??'table'))hub.notifyResourceUpdated('sqlite://content/catalog');return result({saved:true,table,config:next,refreshRequired:true});
 });
}
