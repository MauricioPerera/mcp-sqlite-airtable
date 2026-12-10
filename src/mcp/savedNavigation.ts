import * as z from 'zod/v4';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AuthPrincipal} from '../auth/authTypes.js';
import {getSavedView} from './savedViews.js';
export const NavigationIcon=z.enum(['table','list','home','briefcase','star','bookmark','search','calendar']);
export const navigationIcons={table:'Tabla',list:'Lista',home:'Casa',briefcase:'Trabajo',star:'Estrella',bookmark:'Marcador',search:'Buscar',calendar:'Calendario'};
export const navigationPaths:Record<z.infer<typeof NavigationIcon>,string>={table:'M3 3h14v14H3z M3 8h14 M8 3v14',list:'M6 5h11 M6 10h11 M6 15h11 M3 5h.1 M3 10h.1 M3 15h.1',home:'M2 9l8-7 8 7 M4 8v10h12V8 M8 18v-7h4v7',briefcase:'M2 6h16v12H2z M7 6V3h6v3 M2 11h16 M9 11v2h2v-2',star:'M10 2l2.5 5 5.5.8-4 3.9 1 5.5-5-2.6-5 2.6 1-5.5-4-3.9L7.5 7z',bookmark:'M5 2h10v16l-5-3-5 3z',search:'M13.5 13.5L18 18 M15 8.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0',calendar:'M3 4h14v14H3z M6 2v4 M14 2v4 M3 8h14 M6 11h2 M11 11h2 M6 14h2'};
export type StoredMenu={slug:string;title:string;icon:z.infer<typeof NavigationIcon>;position:number;enabled:boolean;target:{kind:string;savedViewId?:string;[key:string]:unknown}};
export function getSavedNavigation(store:SqliteStoreCore,principal:AuthPrincipal,id:string){
 const view=getSavedView(store,principal,id,true);const db=store.getDriver();db.exec('CREATE TABLE IF NOT EXISTS _mcp_content_menus (slug TEXT PRIMARY KEY,definition_json TEXT NOT NULL)');
 const menus=db.all<{definition_json:string}>('SELECT definition_json FROM _mcp_content_menus').map(r=>JSON.parse(r.definition_json) as StoredMenu).filter(m=>m.target.kind==='saved_view'&&m.target.savedViewId===id).sort((a,b)=>a.position-b.position||a.slug.localeCompare(b.slug));
 return {savedViewId:id,defaultSlug:menus[0]?.slug??'saved_'+id.replace(/^saved_/,'').replace(/-/g,''),defaultTitle:view.name.slice(0,80),icons:navigationIcons,menus:menus.map(m=>({...m,toolName:`agentbase_menu_${m.slug}`})),catalogRefreshRequired:false,navigationLocation:'internal'};
}
