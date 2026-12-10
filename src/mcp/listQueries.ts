import {Visualization,resolveVisualization,buildVisualization,type VisualConfig} from './visualization.js';
import { getSavedNavigation } from './savedNavigation.js';
import { getSavedView, type SavedDefinition } from './savedViews.js';
import * as z from 'zod/v4';
import type {McpServer} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import {assertPermission,canPerform,type AuthPrincipal} from '../auth/authTypes.js';
import {recordSchema} from './recordPresentation.js';
import {getListPresentation,getListUiConfig} from './listPresentation.js';
import {DEFAULT_UI_TIME_ZONE} from './uiTimeZone.js';
import {ListQuery,QueryFilter,QuerySort} from './listQueryConfig.js';
import {entryActions} from './entryForms.js';
import {AGENTBASE_UI_URI} from './appSurface.js';
type Field={name:string;type:string;options:Record<string,unknown>;technical:boolean;label:string;hidden?:boolean};
type Filter=z.infer<typeof QueryFilter>;type Sort=z.infer<typeof QuerySort>;
const textTypes=['text','long_text','email','phone','url','single_select'];
const numericTypes=['number','currency','percent','rating'];
const fold=(v:unknown)=>String(v??'').normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('es');
const empty=(v:unknown)=>v==null||v===''||Array.isArray(v)&&v.length===0;
function items(v:unknown):unknown[]{if(Array.isArray(v))return v;if(typeof v==='string'&&v.startsWith('[')){try{const p=JSON.parse(v);if(Array.isArray(p))return p;}catch{}}return empty(v)?[]:[v];}
export function queryOperators(field:{type:string;options?:Record<string,unknown>}){
 const list=field.type==='multi_select'||field.type==='link'&&field.options?.multiple?['has','not_has']:numericTypes.includes(field.type)||['date','datetime'].includes(field.type)?['eq','neq','gt','gte','lt','lte']:field.type==='checkbox'||field.type==='single_select'||field.type==='link'?['eq','neq']:['contains','eq','neq'];
 return [...list,'is_empty','is_not_empty'];
}
function comparable(value:unknown,field:Field){if(numericTypes.includes(field.type))return Number(value);if(field.type==='date'||field.type==='datetime')return Date.parse(String(value));if(field.type==='checkbox')return value===true||value===1||value==='1'||value==='true';return fold(value);}
export function validateQueryFilter(filter:Filter,field:Field){
 if(!queryOperators(field).includes(filter.operator))throw new Error(`Operador no válido para ${field.label}.`);
 if(['is_empty','is_not_empty'].includes(filter.operator))return;
 const v=filter.value;if(v==null||typeof v==='string'&&!v.trim())throw new Error(`Completa el valor de ${field.label}.`);
 if(numericTypes.includes(field.type)&&(typeof v!=='number'||!Number.isFinite(v)))throw new Error(`${field.label} requiere un número.`);
 if(field.type==='checkbox'&&typeof v!=='boolean')throw new Error(`${field.label} requiere Sí o No.`);
 if(field.type==='date'&&(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v))throw new Error(`${field.label} requiere una fecha de calendario válida.`);
 if(field.type==='datetime'&&(typeof v!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/.test(v)||!Number.isFinite(Date.parse(v))))throw new Error(`${field.label} requiere un instante con zona horaria.`);
 if((field.type==='single_select'||field.type==='multi_select')&&Array.isArray(field.options.choices)&&field.options.choices.length&&!field.options.choices.includes(v))throw new Error(`Opción inválida para ${field.label}.`);
}
function matches(row:Record<string,unknown>,filter:Filter,field:Field){
 const raw=row[field.name];if(filter.operator==='is_empty')return empty(raw);if(filter.operator==='is_not_empty')return !empty(raw);if(empty(raw))return false;
 if(filter.operator==='has'||filter.operator==='not_has'){const found=items(raw).some(v=>fold(v)===fold(filter.value));return filter.operator==='has'?found:!found;}
 const a=comparable(raw,field),b=comparable(filter.value,field);switch(filter.operator){case 'contains':return fold(raw).includes(fold(filter.value));case 'eq':return a===b;case 'neq':return a!==b;case 'gt':return a>b;case 'gte':return a>=b;case 'lt':return a<b;case 'lte':return a<=b;default:return false;}
}
export function applyListQuery(rows:Record<string,unknown>[],fields:Field[],query:{search?:string;filters?:Filter[];sorts?:Sort[]},searchFields:string[],key:string){
 const map=new Map(fields.map(f=>[f.name,f]));const q=fold(query.search?.trim());
 const filtered=rows.filter(row=>(!q||searchFields.some(name=>items(row[name]).some(value=>fold(value).includes(q))))&&(query.filters??[]).every(f=>matches(row,f,map.get(f.field)!)));
 filtered.sort((a,b)=>{
  for(const sort of query.sorts??[]){const field=map.get(sort.field)!,av=a[sort.field],bv=b[sort.field];if(empty(av)||empty(bv)){if(empty(av)&&empty(bv))continue;return empty(av)?1:-1;}const x=comparable(av,field),y=comparable(bv,field);const comparison=typeof x==='string'&&typeof y==='string'?x.localeCompare(y,'es',{numeric:true,sensitivity:'base'}):x===y?0:x<y?-1:1;if(comparison)return sort.direction==='desc'?-comparison:comparison;}
  return query.sorts?.length?String(a[key]??'').localeCompare(String(b[key]??''),'es',{numeric:true}):0;
 });return filtered;
}
export function readInteractiveList(store:SqliteStoreCore,at:AirtableEngine|undefined,principal:AuthPrincipal,input:{table?:string;viewId?:string;savedViewId?:string;constraints?:SavedDefinition['constraints'];searchFieldsOverride?:string[];limit?:number;offset?:number;query?:z.infer<typeof ListQuery>;title?:string;visualization?:VisualConfig}){
 const saved=input.savedViewId?getSavedView(store,principal,input.savedViewId):undefined;
 if(saved)input={...input,table:saved.table,viewId:saved.viewId,query:input.query??saved.query,limit:input.limit??saved.limit,title:saved.name,visualization:input.visualization??saved.visualization,constraints:saved.constraints,searchFieldsOverride:saved.query.search?saved.searchFields:undefined};
 const view=input.viewId?at?.getView(input.viewId):undefined;if(input.viewId&&!view)throw new Error('Vista no encontrada.');
 if(view)assertPermission(principal,'read',{baseId:view.baseId,table:view.tableSlug});
 const physicalTable=view?at!.getTable(view.baseId,view.tableSlug).physicalTable:input.table!;assertPermission(principal,'read',{physicalTable});
 const projection=input.constraints?input.constraints.visibleFields.filter(name=>!view?.visibleFields||name==='id'||view.visibleFields.includes(name)):view?.visibleFields;
 const baseFilters=[...(view?.filters??[]),...(input.constraints?.filters??[])];
 const info=at?.findTableByPhysicalName(physicalTable),config=getListUiConfig(store,physicalTable),settings=config.queryControls??{},schema=recordSchema(store,at,physicalTable);
 const fields=schema.fields.map(f=>({...f,...config.fields?.[f.name]})).filter(f=>(!projection||f.name==='id'||projection.includes(f.name))&&!f.hidden&&(!f.technical||config.showTechnicalFields)&&(!config.columns||config.columns.includes(f.name))) as Field[];
 const requestedVisualization=input.visualization??config.visualization;const visualization=requestedVisualization?resolveVisualization(requestedVisualization,fields,config.timeZone??DEFAULT_UI_TIME_ZONE):undefined;
 const available=new Set(fields.map(f=>f.name));const select=(names:string[]|undefined,fallback:Field[])=>[...new Set(names??fallback.map(f=>f.name))].filter(name=>available.has(name));
 const allowedSearchFields=settings.searchEnabled===false?[]:select(settings.searchFields,fields.filter(f=>textTypes.includes(f.type)||f.type==='multi_select'));
 if(input.searchFieldsOverride?.some(name=>!allowedSearchFields.includes(name)))throw new Error('La búsqueda guardada usa campos que ya no están habilitados. Revisa la configuración del listado.');
 const searchFields=input.searchFieldsOverride??allowedSearchFields;
 const filterFields=settings.filtersEnabled===false?[]:select(settings.filterFields,fields.filter(f=>f.type!=='json'));
 const sortFields=settings.sortEnabled===false?[]:select(settings.sortFields,fields.filter(f=>!['json','multi_select','link'].includes(f.type)));
 const defaults={filters:(settings.defaultFilters??[]).filter(f=>filterFields.includes(f.field)),sorts:(settings.defaultSort??[]).filter(s=>sortFields.includes(s.field))};
 const query={search:input.query?.search?.trim()??'',filters:input.query?.filters??defaults.filters,sorts:input.query?.sorts??defaults.sorts};
 if(query.search&&!searchFields.length)throw new Error('La búsqueda no está habilitada en esta vista.');
 const byName=new Map(fields.map(f=>[f.name,f]));for(const f of query.filters){if(!filterFields.includes(f.field))throw new Error('Este campo no está habilitado para filtrar en la vista.');validateQueryFilter(f,byName.get(f.field)!);}
 for(const s of query.sorts)if(!sortFields.includes(s.field))throw new Error('Este campo no está habilitado para ordenar en la vista.');
 const limit=input.limit??settings.pageSize??25,offset=input.offset??0,key=store.describeTable(physicalTable).primaryKey??'id';
 const read=(start:number,size:number)=>info&&at?at.readRecords(info.baseId,info.tableSlug,{filters:baseFilters,sorts:input.constraints?.sorts??view?.sorts,visibleFields:projection?.length?projection:projection?['id']:undefined,limit:size,offset:start,expandLinks:false}):store.readRecords(physicalTable,{filters:baseFilters,orderBy:input.constraints?.sorts,columns:projection?[...new Set([key,...projection])]:undefined,limit:size,offset:start});
 const active=Boolean(query.search||query.filters.length||query.sorts.length),aggregate=visualization&&!['table','cards'].includes(visualization.type);let page,baseTotal,allRows:Record<string,unknown>[]|undefined;
 if(active||aggregate){const first=read(0,1000);baseTotal=first.total;if(baseTotal>10000)throw new Error('Esta consulta supera 10,000 registros de origen. Reduce primero la vista guardada para aplicar estos controles.');const all=[...first.rows];while(all.length<baseTotal){const next=read(all.length,1000);if(!next.rows.length)break;all.push(...next.rows);}const rows=applyListQuery(all,fields,query,searchFields,key);allRows=rows;page={rows:rows.slice(offset,offset+limit),total:rows.length,limit,offset};}
 else {page=read(offset,limit);baseTotal=page.total;}
 const groups=view?.groupBy?Object.fromEntries([...new Set(page.rows.map(r=>String(r[view.groupBy!]??'(unassigned)')))].map(name=>[name,page.rows.filter(r=>String(r[view.groupBy!]??'(unassigned)')===name)])):undefined;
 const formTarget=info&&canPerform(principal,'schema',{baseId:info.baseId,table:info.tableSlug})?{baseId:info.baseId,table:info.tableSlug}:undefined;
 const visualData=visualization&&aggregate?buildVisualization((allRows??[]).map(row=>Object.fromEntries([key,...fields.map(f=>f.name)].filter(name=>name in row).map(name=>[name,row[name]]))),visualization,fields,config.timeZone??DEFAULT_UI_TIME_ZONE):undefined;
 return {visualization,visualData,savedNavigation:saved?getSavedNavigation(store,principal,saved.id):undefined,savedViewId:saved?.id,savedView:saved?{id:saved.id,name:saved.name,revision:saved.revision}:undefined,savedViewsCanSave:canPerform(principal,'schema',{physicalTable}),table:input.title??view?.name??physicalTable,physicalTable,...page,limit,offset,baseTotal,view,viewId:input.viewId,groups,recordKey:key,formTarget,entryActions:entryActions(at,principal,physicalTable),listPresentation:getListPresentation(store,at,physicalTable,page.rows),query,queryControls:{fields:fields.map(f=>({...f,operators:queryOperators(f)})),searchFields,filterFields,sortFields,searchPlaceholder:settings.searchPlaceholder??'Buscar en este listado…',pageSize:settings.pageSize??25,timeZone:config.timeZone??DEFAULT_UI_TIME_ZONE,baseViewConstrained:Boolean(baseFilters.length),maxFilters:8,maxSorts:3}};
}
export function attachListQueries(mcp:McpServer,store:SqliteStoreCore,principal:()=>AuthPrincipal,at?:AirtableEngine){
 mcp.registerTool('agentbase_query_list',{title:'Buscar, filtrar y ordenar listado',description:'Consulta de solo lectura para UI. Búsqueda OR entre campos habilitados; filtros AND adicionales a la vista guardada, orden y paginación global. Respeta columnas y configuración list_ui_configure.queryControls. visualization permite table/cards/kanban/bar/donut/calendar, groupBy, metric count/sum/avg/min/max, valueField, dateField, titleField y month YYYY-MM. Gráficos, kanban y calendario usan todo el conjunto filtrado; límites explícitos, sin resultados parciales. No modifica vistas, registros ni suscripciones.',inputSchema:z.object({table:z.string().min(1).optional(),viewId:z.string().min(1).optional(),savedViewId:z.string().min(1).optional(),query:ListQuery.optional(),visualization:Visualization.optional(),limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).default(0)}).refine(v=>[v.table,v.viewId,v.savedViewId].filter(Boolean).length===1,'Indica table, viewId o savedViewId.'),annotations:{readOnlyHint:true,destructiveHint:false},_meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI}},async input=>{const output=readInteractiveList(store,at,principal(),input);return {content:[{type:'text' as const,text:JSON.stringify(output)}],structuredContent:output};});
}
