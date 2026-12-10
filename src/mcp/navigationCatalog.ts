import {getListUiConfig} from './listPresentation.js';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import {canPerform,canReadPhysicalTable,type AuthPrincipal} from '../auth/authTypes.js';
import {getSavedView,listSavedViews} from './savedViews.js';
import {navigationPaths,type StoredMenu} from './savedNavigation.js';

/** Only navigation metadata; no record values, secrets or executable user markup. */
export function readNavigation(store:SqliteStoreCore,at:AirtableEngine,p:AuthPrincipal){
 const db=store.getDriver();
 const exists=db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='_mcp_content_menus'");
 const rows=exists?db.all<{definition_json:string}>('SELECT definition_json FROM _mcp_content_menus'):[];
 const menus=rows.map(r=>JSON.parse(r.definition_json) as StoredMenu).filter(m=>m.enabled).flatMap(m=>{
  try{
   let destination: {savedViewId:string}|{viewId:string}|{table:string};
   if(m.target.kind==='saved_view'){
    const v=getSavedView(store,p,m.target.savedViewId!);store.describeTable(v.table);
    if(v.viewId){const source=at.getView(v.viewId);if(!source||!canPerform(p,'read',{baseId:source.baseId,table:source.tableSlug}))return [];}
    destination={savedViewId:v.id};
   }else if(m.target.kind==='view'){
    const v=at.getView(String(m.target.viewId));if(!v||!canPerform(p,'read',{baseId:v.baseId,table:v.tableSlug}))return [];
    at.getTable(v.baseId,v.tableSlug);destination={viewId:v.id};
   }else{
    const base=String(m.target.baseId),table=String(m.target.table);
    if(!canPerform(p,'read',{baseId:base,table}))return [];
    destination={table:at.getTable(base,table).physicalTable};
   }
   return [{slug:m.slug,title:m.title,icon:m.icon,position:m.position,destination}];
  }catch{return [];}
 }).sort((a,b)=>a.position-b.position||a.slug.localeCompare(b.slug));
 const views=listSavedViews(store,p).filter(v=>{try{store.describeTable(v.table);if(v.viewId){const s=at.getView(v.viewId);return !!s&&canPerform(p,'read',{baseId:s.baseId,table:s.tableSlug});}return true;}catch{return false;}}).map(v=>({id:v.id,name:v.name,icon:getListUiConfig(store,v.table).icon??'bookmark',destination:{savedViewId:v.id}}));
 const tables=store.listTables().filter(t=>canReadPhysicalTable(p,t.name)).map(t=>({name:t.name,icon:getListUiConfig(store,t.name).icon??'table',destination:{table:t.name}}));
 return {menus,views,tables,icons:navigationPaths};
}
