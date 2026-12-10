import {getListUiConfig} from './listPresentation.js';
import { listSavedViews } from './savedViews.js';
import {attachTrashAppSurface} from './trashAppSurface.js';
import { readInteractiveList } from './listQueries.js';
import { entryActions } from './entryForms.js';
import { getListPresentation } from './listPresentation.js';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import { assertPermission, canPerform, canReadPhysicalTable, type AuthPrincipal } from '../auth/authTypes.js';
import { widgetHtml } from './appWidget.js';
import { getRecordPresentation } from './recordPresentation.js';

export const AGENTBASE_UI_URI = 'ui://agentbase/table-v37.html';
const uri = AGENTBASE_UI_URI;
export function attachAppSurface(mcp: McpServer, store: SqliteStoreCore, principal: () => AuthPrincipal, airtable?: AirtableEngine, navigationOrigin?:string): void {
  attachTrashAppSurface(mcp,store,principal,navigationOrigin);
  const uiMeta={ui:{csp:{connectDomains:navigationOrigin?[navigationOrigin]:[]}},'openai/widgetCSP':{connect_domains:navigationOrigin?[navigationOrigin]:[],resource_domains:[]},'openai/ui':{availableDisplayModes:['inline','fullscreen'],preferredDisplayMode:'fullscreen'}};
  mcp.registerResource('agentbase-table-widget-v36','ui://agentbase/table-v36.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v36.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v35','ui://agentbase/table-v35.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v35.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v34','ui://agentbase/table-v34.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v34.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v33','ui://agentbase/table-v33.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v33.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v32','ui://agentbase/table-v32.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v32.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v31','ui://agentbase/table-v31.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v31.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v30','ui://agentbase/table-v30.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v30.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v29','ui://agentbase/table-v29.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v29.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v28','ui://agentbase/table-v28.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v28.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v27','ui://agentbase/table-v27.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v27.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v26','ui://agentbase/table-v26.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v26.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v25','ui://agentbase/table-v25.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v25.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v24','ui://agentbase/table-v24.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v24.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v23','ui://agentbase/table-v23.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v23.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v22','ui://agentbase/table-v22.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v22.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v21','ui://agentbase/table-v21.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v21.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v20','ui://agentbase/table-v20.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v20.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v19','ui://agentbase/table-v19.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v19.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v18','ui://agentbase/table-v18.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v18.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v17','ui://agentbase/table-v17.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v17.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v16','ui://agentbase/table-v16.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v16.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v15','ui://agentbase/table-v15.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v15.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v14','ui://agentbase/table-v14.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v14.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v13','ui://agentbase/table-v13.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v13.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v12','ui://agentbase/table-v12.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v12.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v11','ui://agentbase/table-v11.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v11.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v10','ui://agentbase/table-v10.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v10.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v9','ui://agentbase/table-v9.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v9.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.server.registerCapabilities({extensions:{'openai/mentions':{searchTool:'agentbase_mention_search'}}} as Parameters<typeof mcp.server.registerCapabilities>[0]);
  mcp.registerResource('agentbase-table-widget', uri, {
    title: 'Vista de tabla AgentBase', mimeType: 'text/html;profile=mcp-app',
  }, async () => ({contents:[{uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-table-widget-v5','ui://agentbase/table-v5.html',{},async()=>({contents:[{uri:'ui://agentbase/table-v5.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  for(const version of [6,7,8]) {
    const previousUri=`ui://agentbase/table-v${version}.html`;
    mcp.registerResource(`agentbase-table-widget-v${version}`,previousUri,{},async()=>({contents:[{uri:previousUri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  }
  const oldUri = 'ui://agentbase/table.html';
  mcp.registerResource('agentbase-table-widget-v1', oldUri, {
    title: 'Vista de tabla AgentBase', mimeType: 'text/html;profile=mcp-app',
  }, async () => ({contents:[{uri:oldUri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  const v2Uri = 'ui://agentbase/table-v2.html';
  mcp.registerResource('agentbase-table-widget-v2', v2Uri, {
    title: 'Vista de tabla AgentBase', mimeType: 'text/html;profile=mcp-app',
  }, async () => ({contents:[{uri:v2Uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  const v3Uri = 'ui://agentbase/table-v3.html';
  mcp.registerResource('agentbase-table-widget-v3', v3Uri, {
    title: 'Vista de tabla AgentBase', mimeType: 'text/html;profile=mcp-app',
  }, async () => ({contents:[{uri:v3Uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  const v4Uri = 'ui://agentbase/table-v4.html';
  mcp.registerResource('agentbase-table-widget-v4', v4Uri, {
    title: 'Vista de tabla AgentBase', mimeType: 'text/html;profile=mcp-app',
  }, async () => ({contents:[{uri:v4Uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerTool('agentbase_preview_csv', {
    title:'Abrir CSV en AgentBase',
    description:'Abre un archivo CSV del anfitrión en una vista previa de solo lectura sin importarlo a AgentBase.',
    inputSchema:z.object({file:z.object({name:z.string().min(1),resourceUri:z.string().min(1)})}),
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    _meta:{ui:{resourceUri:uri},'openai/ui':{entrypoints:[{type:'file',extensions:['.csv']}]},'openai/outputTemplate':uri},
  }, async ({file}) => ({content:[{type:'text' as const,text:`Vista previa de ${file.name}`}],structuredContent:{fileName:file.name}}));
  mcp.registerTool('agentbase_mention_search', {
    title:'Buscar tablas y vistas de AgentBase',
    description:'Busca tablas y vistas autorizadas para mencionarlas en el chat.',
    inputSchema:z.object({query:z.string().max(200)}),
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    _meta:{ui:{visibility:['app']}},
  }, async ({query}) => {
    const q=query.trim().toLocaleLowerCase();
    const tables=store.listTables().filter(t=>canReadPhysicalTable(principal(),t.name)&&t.name.toLocaleLowerCase().includes(q)).map(t=>({type:'resource_link' as const,uri:`sqlite://tables/${encodeURIComponent(t.name)}`,name:t.name,description:'Tabla de AgentBase'}));
    const views=(airtable?.listViews()??[]).filter(v=>canPerform(principal(),'read',{baseId:v.baseId,table:v.tableSlug})&&`${v.name} ${v.baseId} ${v.tableSlug}`.toLocaleLowerCase().includes(q)).map(v=>({type:'resource_link' as const,uri:v.resourceUri,name:v.name,description:`Vista ${v.baseId}.${v.tableSlug}`}));
    const saved=listSavedViews(store,principal()).filter(v=>v.name.toLocaleLowerCase().includes(q)).map(v=>({type:'resource_link' as const,uri:v.resourceUri,name:v.name,description:'Vista de consulta guardada'}));
    const items=[...tables,...views,...saved].slice(0,50);
    return {content:[],structuredContent:{items}};
  });
  mcp.registerTool('agentbase_open_browser', {
    title:'AgentBase',
    description:'Abre un explorador de solo lectura para elegir entre las tablas autorizadas.',
    inputSchema:z.object({}), annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    _meta:{ui:{resourceUri:uri},'openai/ui':{entrypoints:[{type:'global'},{type:'thread'}]},'openai/outputTemplate':uri},
  }, async () => {
    const tables=store.listTables().filter(t=>canReadPhysicalTable(principal(),t.name)).map(t=>({name:t.name,icon:getListUiConfig(store,t.name).icon??'table'}));
    const legacyViews=(airtable?.listViews() ?? []).filter(v=>canPerform(principal(),'read',{baseId:v.baseId,table:v.tableSlug})).map(v=>({id:v.id,name:v.name,baseId:v.baseId,table:v.tableSlug,type:v.type}));
    const saved=listSavedViews(store,principal()).map(v=>({id:v.id,savedViewId:v.id,name:v.name,baseId:'Consulta guardada',table:v.table,type:v.visualization?.type??v.type}));
    const views=[...legacyViews,...saved];
    return {content:[{type:'text' as const,text:JSON.stringify({tables,views})}],structuredContent:{tables,views}};
  });
  mcp.registerTool('agentbase_show_view', {
    title:'Mostrar vista guardada',
    description:'Muestra una vista guardada, aplicando sus filtros, orden y columnas. Usa at_list_views para encontrarla; crea vistas con at_create_view.',
    inputSchema:z.object({viewId:z.string().min(1),limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).default(0)}),
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri},
  }, async ({viewId,limit,offset}) => {
    const result=readInteractiveList(store,airtable,principal(),{viewId,limit,offset});
    return {content:[{type:'text' as const,text:JSON.stringify(result)}],structuredContent:result};
  });
  mcp.registerTool('agentbase_show_table', {
    title: 'Mostrar tabla AgentBase',
    description: 'Muestra una página de registros de una tabla física en una interfaz interactiva de solo lectura. Usa sqlite_list_tables para identificar la tabla.',
    inputSchema: z.object({table:z.string().min(1),limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).default(0)}),
    annotations:{readOnlyHint:true, destructiveHint:false, openWorldHint:false},
    _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri},
  }, async ({table,limit,offset}) => {
    const result=readInteractiveList(store,airtable,principal(),{table,limit,offset});
    return {content:[{type:'text' as const,text:JSON.stringify(result)}],structuredContent:result};
  });
  mcp.registerTool('agentbase_show_record', {
    title:'Mostrar una entrada de AgentBase',
    description:'Abre la ficha single de una entrada por recordId. Usa table para una tabla física o viewId para respetar los filtros y las columnas de una vista. Solo lectura; no modifica datos ni suscripciones.',
    inputSchema:z.object({table:z.string().min(1).optional(),viewId:z.string().min(1).optional(),recordId:z.union([z.string().min(1).max(500),z.number().finite()]),allowMissing:z.boolean().optional()}).refine(v=>Boolean(v.table)!==Boolean(v.viewId),'Indica table o viewId, no ambos.'),
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri},
  },async({table,viewId,recordId,allowMissing})=>{
    let row:Record<string,unknown>|null=null;
    let physicalTable=table!;let recordKey:string|undefined;let collectionTitle=table!;let primaryField:string|undefined;
    if(viewId){
      if(!airtable)throw new Error('Las vistas no están disponibles.');
      const view=airtable.getView(viewId);
      if(!view)throw new Error('Vista no encontrada.');
      assertPermission(principal(),'read',{baseId:view.baseId,table:view.tableSlug});
      const info=airtable.getTable(view.baseId,view.tableSlug);
      physicalTable=info.physicalTable;recordKey='id';primaryField=info.primaryField;collectionTitle=view.name;
      row=airtable.readRecords(view.baseId,view.tableSlug,{filters:[...view.filters,{column:'id',operator:'eq',value:recordId}],visibleFields:view.visibleFields,limit:1,expandLinks:false}).rows[0]??null;
    }else{
      assertPermission(principal(),'read',{physicalTable});
      recordKey=store.describeTable(physicalTable).primaryKey??undefined;
      if(!recordKey)throw new Error('Esta tabla no tiene una clave primaria para identificar la entrada.');
      const info=airtable?.findTableByPhysicalName(physicalTable);
      if(info&&airtable){
        const schema=airtable.getTable(info.baseId,info.tableSlug);primaryField=schema.primaryField;collectionTitle=schema.name;
        row=airtable.getRecord(info.baseId,info.tableSlug,recordId,{expandLinks:false});
      }else row=store.getRecord(physicalTable,recordId,recordKey);
    }
    if(!row){if(!allowMissing)throw new Error('Entrada no encontrada en esta tabla o vista.');const output={mode:'single',missing:true,recordId,table:physicalTable,...(viewId?{viewId}:{})};return {content:[],structuredContent:output};}
    const title=primaryField&&row[primaryField]!=null?String(row[primaryField]):`Entrada ${recordId}`;
    const output={mode:'single',row,recordId,recordKey,table:physicalTable,title,collectionTitle,...(viewId?{viewId}:{}),entryActions:entryActions(airtable,principal(),physicalTable),presentation:getRecordPresentation(store,airtable,physicalTable,row)};
    return {content:[{type:'text' as const,text:JSON.stringify(output)}],structuredContent:output};
  });
}
