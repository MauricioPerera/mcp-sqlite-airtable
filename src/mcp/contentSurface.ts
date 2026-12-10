import {getSavedView} from './savedViews.js';
import {NavigationIcon,navigationPaths,getSavedNavigation} from './savedNavigation.js';
import { readInteractiveList } from './listQueries.js';
import { entryActions } from './entryForms.js';
import { getListPresentation } from './listPresentation.js';
import * as z from 'zod/v4';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import type { EventHub } from '../events/eventHub.js';
import { AirtableFieldInputSchema } from '../airtable/types.js';
import { FilterConditionSchema, OrderBySchema } from '../types.js';
import { assertPermission, canPerform, type AuthPrincipal } from '../auth/authTypes.js';
import { widgetHtml } from './appWidget.js';

const Slug = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const Title = z.string().trim().min(1).max(80);
const Icon = NavigationIcon;
const MenuOptions = z.object({slug:Slug,title:Title,icon:Icon.default('table'),position:z.number().int().min(0).max(1000).default(100)});
const Target = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('saved_view'),savedViewId:z.string().min(1)}),
  z.object({kind:z.literal('view'),viewId:z.string().min(1)}),
  z.object({kind:z.literal('table'),baseId:z.string().default('default'),table:Slug}),
]);
type Target = z.infer<typeof Target>;
type Menu = {slug:string;title:string;icon:z.infer<typeof Icon>;position:number;enabled:boolean;target:Target};
type MenuRow = {slug:string;definition_json:string};
type ContentRow = {base_id:string;slug:string;definition_json:string};
const uri='ui://agentbase/content-v18.html';
const result=(output:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(output)}],structuredContent:output});

/** Persistent declarations; tools and UI are generated from data, never executable code. */
export function attachContentSurface(mcp:McpServer,store:SqliteStoreCore,hub:EventHub,principal:()=>AuthPrincipal,airtable:AirtableEngine,navigationOrigin?:string):void {
  const uiMeta={ui:{csp:{connectDomains:navigationOrigin?[navigationOrigin]:[]}},'openai/widgetCSP':{connect_domains:navigationOrigin?[navigationOrigin]:[],resource_domains:[]},'openai/ui':{availableDisplayModes:['inline','fullscreen'],preferredDisplayMode:'fullscreen'}};
  mcp.registerResource('agentbase-content-ui-v17','ui://agentbase/content-v17.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v17.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v16','ui://agentbase/content-v16.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v16.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v15','ui://agentbase/content-v15.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v15.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v14','ui://agentbase/content-v14.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v14.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v13','ui://agentbase/content-v13.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v13.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v12','ui://agentbase/content-v12.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v12.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v11','ui://agentbase/content-v11.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v11.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v10','ui://agentbase/content-v10.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v10.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v9','ui://agentbase/content-v9.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v9.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v8','ui://agentbase/content-v8.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v8.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v7','ui://agentbase/content-v7.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v7.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v6','ui://agentbase/content-v6.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v6.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v5','ui://agentbase/content-v5.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v5.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v4','ui://agentbase/content-v4.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v4.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v3','ui://agentbase/content-v3.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v3.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v2','ui://agentbase/content-v2.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v2.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  mcp.registerResource('agentbase-content-ui-v1','ui://agentbase/content-v1.html',{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:'ui://agentbase/content-v1.html',mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  const db=store.getDriver();
  db.exec(`CREATE TABLE IF NOT EXISTS _mcp_content_types (
    base_id TEXT NOT NULL, slug TEXT NOT NULL, definition_json TEXT NOT NULL,
    PRIMARY KEY(base_id,slug));
    CREATE TABLE IF NOT EXISTS _mcp_content_menus (
    slug TEXT PRIMARY KEY, definition_json TEXT NOT NULL);`);
  const registered=new Map<string,RegisteredTool>();
  const menus=()=>db.all<MenuRow>('SELECT slug,definition_json FROM _mcp_content_menus')
    .map(r=>JSON.parse(r.definition_json) as Menu).sort((a,b)=>a.position-b.position||a.slug.localeCompare(b.slug));
  function scope(target:Target){
    if(target.kind==='saved_view'){const view=getSavedView(store,principal(),target.savedViewId,true);store.describeTable(view.table);if(view.viewId){const source=airtable.getView(view.viewId);if(!source)throw new Error('El origen de la vista guardada ya no existe.');assertPermission(principal(),'read',{baseId:source.baseId,table:source.tableSlug});}return {physicalTable:view.table};}
    if(target.kind==='table') {airtable.getTable(target.baseId,target.table);return {baseId:target.baseId,table:target.table};}
    const v=airtable.getView(target.viewId);
    if(!v)throw new Error('La vista del menú no existe.');
    airtable.getTable(v.baseId,v.tableSlug);
    return {baseId:v.baseId,table:v.tableSlug};
  }
  function visible(menu:Menu){try{if(menu.target.kind==='saved_view')getSavedView(store,principal(),menu.target.savedViewId);return canPerform(principal(),'read',scope(menu.target));}catch{return false;}}
  function saveMenu(menu:Menu){
    const existing=menus().find(m=>m.slug===menu.slug);
    if(existing)assertPermission(principal(),'schema',scope(existing.target));
    assertPermission(principal(),'schema',scope(menu.target));
    if(!existing&&menus().length>=32)throw new Error('Límite de 32 opciones de menú; reutiliza o desactiva una existente.');
    db.run('INSERT INTO _mcp_content_menus (slug,definition_json) VALUES (?,?) ON CONFLICT(slug) DO UPDATE SET definition_json=excluded.definition_json',menu.slug,JSON.stringify(menu));
    return {...menu,toolName:`agentbase_menu_${menu.slug}`};
  }
  const icons=navigationPaths;
  function sync(){
    const active=menus().filter(m=>m.enabled&&visible(m));
    for(const [slug,tool] of registered)if(!active.some(m=>m.slug===slug)){tool.remove();registered.delete(slug);}
    for(const menu of active){
      registered.get(menu.slug)?.remove();
      const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="${icons[menu.icon]}" fill="none" stroke="#8d99ae" stroke-width="1.33" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
      const tool=mcp.registerTool(`agentbase_menu_${menu.slug}`,{
        title:menu.title,description:`Abre ${menu.title}, una sección configurable de AgentBase.`,
        icons:[{src:`data:image/svg+xml,${encodeURIComponent(svg)}`,mimeType:'image/svg+xml',sizes:['20x20']}],
        inputSchema:z.object({limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).default(0)}),
        annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
        _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri},
      },async({limit,offset})=>{
        // Re-read declarations: cached tools cannot bypass an unpublish or changed permission.
        const current=menus().find(m=>m.slug===menu.slug);
        if(!current?.enabled)throw new Error('Esta opción de menú está desactivada.');
        assertPermission(principal(),'read',scope(current.target));
        if(current.target.kind==='saved_view')return result({...readInteractiveList(store,airtable,principal(),{savedViewId:current.target.savedViewId,limit,offset}),table:current.title,menuSlug:current.slug});
        if(current.target.kind==='view')return result({...readInteractiveList(store,airtable,principal(),{viewId:current.target.viewId,limit,offset,title:current.title}),menuSlug:current.slug});
        const table=airtable.getTable(current.target.baseId,current.target.table);
        return result({...readInteractiveList(store,airtable,principal(),{table:table.physicalTable,limit,offset,title:current.title}),menuSlug:current.slug});
      });
      registered.set(menu.slug,tool);
    }
  }
  function changed(){
    sync();
    hub.bus.publish({kind:'tools_list_changed'});
    hub.notifyResourceUpdated('sqlite://content/catalog');
    if(mcp.isConnected())mcp.sendToolListChanged();
  }
  mcp.registerResource('agentbase-content-ui',uri,{mimeType:'text/html;profile=mcp-app',title:'Contenido de AgentBase'},async()=>({contents:[{uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml,_meta:uiMeta}]}));
  function catalog(){
    const types=db.all<ContentRow>('SELECT * FROM _mcp_content_types ORDER BY base_id,slug')
      .filter(r=>{try{airtable.getTable(r.base_id,r.slug);return canPerform(principal(),'read',{baseId:r.base_id,table:r.slug});}catch{return false;}})
      .map(r=>({...JSON.parse(r.definition_json),table:airtable.getTable(r.base_id,r.slug)}));
    return {contentTypes:types,menus:menus().filter(visible).map(m=>({...m,toolName:`agentbase_menu_${m.slug}`}))};
  }
  mcp.registerResource('agentbase-content-catalog','sqlite://content/catalog',{mimeType:'application/json',title:'Tipos de contenido y navegación'},async()=>({contents:[{uri:'sqlite://content/catalog',mimeType:'application/json',text:JSON.stringify(catalog())}]}));
  mcp.registerTool('content_catalog',{
    title:'Catálogo de contenido y menús',description:'Lista los tipos de contenido, campos, vistas predeterminadas y menús configurados. Los accesos activos aparecen en la barra interna de AgentBase y se actualizan por eventos.',
    inputSchema:z.object({}),annotations:{readOnlyHint:true,destructiveHint:false},
  },async()=>result(catalog()));
  mcp.registerTool('content_type_create',{
    title:'Crear tipo de contenido',description:'Crea un tipo de contenido como un CPT: tabla con campos, vista predeterminada y acceso lateral interno opcional. Todo se guarda como datos; no requiere modificar código ni reiniciar el servidor. Para cambiar campos después usa at_add_field/at_update_field.',
    inputSchema:z.object({baseId:Slug.default('default'),slug:Slug,title:Title,description:z.string().max(1000).optional(),fields:z.array(AirtableFieldInputSchema).min(1).max(80),primaryField:z.string().optional(),menu:MenuOptions.optional()}),
    annotations:{readOnlyHint:false,destructiveHint:false},
  },async(input)=>{
    assertPermission(principal(),'schema',{baseId:input.baseId,table:input.slug});
    const output=store.withTransaction(()=>{
      if(db.get('SELECT slug FROM _mcp_content_types WHERE base_id=? AND slug=?',input.baseId,input.slug))throw new Error('El tipo ya existe; usa content_catalog y las herramientas at_* para editarlo.');
      const table=airtable.createTable({baseId:input.baseId,slug:input.slug,name:input.title,description:input.description,fields:input.fields,primaryField:input.primaryField});
      const view=airtable.createView({baseId:input.baseId,tableSlug:input.slug,name:input.title,type:'grid',visibleFields:input.fields.map(f=>f.name)});
      const definition={baseId:input.baseId,slug:input.slug,title:input.title,description:input.description,defaultViewId:view.id};
      db.run('INSERT INTO _mcp_content_types (base_id,slug,definition_json) VALUES (?,?,?)',input.baseId,input.slug,JSON.stringify(definition));
      const menu=input.menu?saveMenu({...input.menu,enabled:true,target:{kind:'view',viewId:view.id}}):undefined;
      return {created:true,contentType:definition,table,view,...(menu?{menu}:{})};
    });
    changed();return result(output);
  });
  mcp.registerTool('content_view_create',{
    title:'Crear vista de contenido y menú',description:'Crea una vista guardada filtrada, ordenada o agrupada y, opcionalmente, su propio acceso en la barra interna de AgentBase. Acepta cualquier tabla Airtable existente.',
    inputSchema:z.object({baseId:Slug.default('default'),table:Slug,name:Title,type:z.enum(['grid','list','kanban']).default('grid'),filters:z.array(FilterConditionSchema).optional(),sorts:z.array(OrderBySchema).optional(),visibleFields:z.array(z.string()).optional(),groupBy:z.string().optional(),menu:MenuOptions.optional()}),
    annotations:{readOnlyHint:false,destructiveHint:false},
  },async(input)=>{
    assertPermission(principal(),'schema',{baseId:input.baseId,table:input.table});
    const output=store.withTransaction(()=>{
      const view=airtable.createView({...input,tableSlug:input.table});
      const menu=input.menu?saveMenu({...input.menu,enabled:true,target:{kind:'view',viewId:view.id}}):undefined;
      return {created:true,view,...(menu?{menu}:{})};
    });changed();return result(output);
  });
  mcp.registerTool('content_menu_set',{
    title:'Crear o configurar opción de menú',description:'Crea o actualiza por slug un acceso en la barra interna de AgentBase para una tabla, vista Airtable o consulta guardada (target kind=saved_view, savedViewId). Permite cambiar título, icono, posición y destino. enabled=false retira el acceso sin borrar contenido ni suscripciones; enabled=true lo vuelve a publicar.',
    inputSchema:MenuOptions.extend({target:Target,enabled:z.boolean().default(true)}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true},
  },async(input)=>{const menu=saveMenu(input);changed();return result({menu});});
  mcp.registerTool('saved_view_menu_get',{
    title:'Consultar accesos laterales de una vista guardada',description:'Devuelve los accesos existentes, incluidos desactivados, el slug estable y los iconos disponibles. Consulta antes de configurar para evitar duplicados. AgentBase actualiza la barra interna por eventos.',inputSchema:z.object({savedViewId:z.string().min(1)}),annotations:{readOnlyHint:true,destructiveHint:false},
  },async({savedViewId})=>result(getSavedNavigation(store,principal(),savedViewId)));
  mcp.registerTool('saved_view_menu_set',{
    title:'Publicar o configurar acceso lateral de vista guardada',description:'Crea o actualiza un acceso interno con título e icono. Sin slug reutiliza el primer acceso de esa vista o usa un slug estable, sin duplicados. Propiedades omitidas se conservan; enabled=false desactiva sin borrar vista, datos ni suscripciones. Para volver a publicar enabled=true. La barra interna se actualiza por SSE sin refrescar el catálogo del plugin. Usa saved_view_menu_get para inspeccionar.',
    inputSchema:z.object({savedViewId:z.string().min(1),slug:Slug.optional(),title:Title.optional(),icon:Icon.optional(),position:z.number().int().min(0).max(1000).optional(),enabled:z.boolean().optional()}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true},
  },async(input)=>{
    const navigation=getSavedNavigation(store,principal(),input.savedViewId);const slug=input.slug??navigation.defaultSlug;const existing=menus().find(m=>m.slug===slug);
    const enabled=input.enabled??existing?.enabled??true;if(enabled)getSavedView(store,principal(),input.savedViewId);
    const menu=saveMenu({slug,title:input.title??existing?.title??navigation.defaultTitle,icon:input.icon??existing?.icon??'bookmark',position:input.position??existing?.position??100,enabled,target:{kind:'saved_view',savedViewId:input.savedViewId}});changed();return result({menu,navigation:getSavedNavigation(store,principal(),input.savedViewId),catalogRefreshRequired:false,pinningManagedByHost:false,navigationLocation:'internal'});
  });
  sync();
}
