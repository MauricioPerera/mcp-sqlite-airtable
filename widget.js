import {createTableIcon} from './table-icons.js';
import {openTableSettings} from './table-settings-ui.js';
import {applyHostTheme} from './app-theme.js';
import {mountUsers} from './scripts/user-admin-ui/users-ui.js';
import {mountWebhooks} from './scripts/webhook-ui/webhooks-ui.js';
import usersCss from './scripts/user-admin-ui/users.css';
import webhooksCss from './scripts/webhook-ui/webhooks.css';
import {drawVisualControls,drawVisualBody,visualLabels} from './visual-views.js';
import {createLiveDataController} from './live-data.js';
import {drawSavedNavigation} from './saved-menu-ui.js';
import {createInternalNavigation} from './internal-navigation.js';
import {createTrashUI} from './trash-ui.js';
import {drawListQueries} from './list-query-ui.js';
import {drawEntryForm} from './entry-form-ui.js';
import {formatRecordValue} from './record-format.js';
import { App } from '@modelcontextprotocol/ext-apps';
import { OpenAIExtensions } from '@openai/mcp-extensions/app';
import Papa from 'papaparse';

const app = new App({name:'AgentBase',version:'0.2.0'});
const extensions = new OpenAIExtensions(app);
const root = document.getElementById('root');
const internalNavigation=createInternalNavigation({root,app,el,button,home:loadTables,onData:table=>liveData.invalidate(table),onReady:()=>liveData.ready(),onRevoked:()=>{liveData.stop();liveNotice('error','La conexión perdió autorización. Tu borrador se conserva.');},open:destination=>destination.savedViewId?openSavedView(destination.savedViewId):destination.viewId?openView(destination.viewId):openTable(destination.table)});
let state = null;
let catalog = null;
let previousListing = null;
let entryReturn = null;
let busy = false;
let connected = false;
let pendingFile = null;
let lastDeepLink = null;
let automaticRender=false;
function resetContentMode(mode) {
 root.classList.remove('ua-root','webhooks-admin','record-profile','typed-list','entry-form','trash-selection');
 root.classList.add('agentbase-content');
 if(mode)root.classList.add(mode);
}

const liveData=createLiveDataController({context:liveContext,isBusy:()=>busy,read:readLiveData,apply:applyLiveData,notice:liveNotice});
window.addEventListener('pagehide',()=>liveData.stop());
function liveContext(){
 if(state?.entryForm)return {table:state.entryForm.table,editing:true};
 if(state?.mode==='single')return {table:state.table,single:true,data:state};
 if(Array.isArray(state?.rows))return {table:state.physicalTable||state.table,data:state};
 return null;
}
function liveNotice(kind,message){
 root.querySelector('.live-data-notice')?.remove();if(!kind)return;
 const texts={pending:'Hay cambios en los datos. Tu formulario y los cambios sin guardar se conservan; se actualizarán al volver al listado.',updated:'Datos actualizados por eventos.',missing:'La entrada fue eliminada o ya no pertenece a esta vista.',error:'No se pudieron actualizar los datos. Puedes usar Actualizar.'};
 const note=el('p',message||texts[kind],'live-data-notice');note.setAttribute('role','status');note.dataset.kind=kind;root.prepend(note);
}
async function readLiveData(context){
 const data=context.data;const args=context.single?{...(data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table}),recordId:data.recordId,allowMissing:true}:{...queryTarget(data),query:data.query,visualization:data.visualization,offset:data.offset,limit:data.limit};
 const name=context.single?'agentbase_show_record':'agentbase_query_list';
 const request=async()=>{const r=await app.callServerTool({name,arguments:args});if(r.isError||!r.structuredContent)throw new Error(r.content?.find(c=>c.type==='text')?.text||'No se pudieron actualizar los datos.');return r.structuredContent;};
 let result=await request();if(!context.single&&result.total>0&&result.offset>=result.total){args.offset=Math.floor((result.total-1)/result.limit)*result.limit;result=await request();}return result;
}
function applyLiveData(data,preserveVisualControls=true){
 // Reuse the actual controls, including closures, validation errors and draft values.
 const forms=[...root.querySelectorAll('.list-query-panel,.saved-navigation'+(preserveVisualControls?',.visual-controls':''))].map(node=>({node,selector:node.classList.contains('list-query-panel')?'.list-query-panel':node.classList.contains('visual-controls')?'.visual-controls':'.saved-navigation'}));
 const focus=document.activeElement;const selection=focus&&'selectionStart' in focus?[focus.selectionStart,focus.selectionEnd]:null;const scroll=[window.scrollX,window.scrollY];
 automaticRender=true;try{render(data);}finally{automaticRender=false;}
 if(!data.missing)for(const {node,selector} of forms){
  const fresh=root.querySelector(selector);
  if(selector==='.list-query-panel'){
   const status=node.querySelector('.query-panel-footer > .query-results'),updated=fresh?.querySelector('.query-panel-footer > .query-results');
   if(status&&updated)status.textContent=updated.textContent;
  }
  fresh?.replaceWith(node);
 }
 if(focus&&root.contains(focus)){focus.focus({preventScroll:true});if(selection)try{focus.setSelectionRange(...selection);}catch{}}
 window.scrollTo(...scroll);
}
function returnToCurrent(data){if(data?.mode==='single')return call('agentbase_show_record',{...(data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table}),recordId:data.recordId,allowMissing:true});if(Array.isArray(data?.rows)){state=data;return load(data.offset);}return loadTables();}

const trashUI=createTrashUI({root,el,button,header,loadTables,openForm:()=>call('agentbase_restore_form',{}),onBusy:value=>{busy=value;},request:async(name,args)=>{
  const response=await app.callServerTool({name,arguments:args});
  if(response.isError||!response.structuredContent)throw new Error(response.content?.find(c=>c.type==='text')?.text||'No se pudo completar la operación. Tu selección se conserva.');
  return response.structuredContent;
}});
function el(tag, text, className) { const e=document.createElement(tag); if(text!==undefined)e.textContent=text; if(className)e.className=className; return e; }
function button(text, cls, onClick) {const b=el('button',text,cls); b.type='button'; b.onclick=onClick; return b;}
function label(kind) {return ({...visualLabels,grid:'Tabla',list:'Lista'})[kind]||kind||'Tabla';}
function stringify(v) { return v==null?'—':typeof v==='object'?JSON.stringify(v):String(v); }
function header(title,subtitle,back) {
  const top=el('header',undefined,'header');
  const brand=el('div',undefined,'brand');const mark=el('span','A','brand-mark');mark.setAttribute('aria-hidden','true');
  const brandText=el('div');brandText.append(el('span','AGENTBASE','brand-name'),el('span','Explorador de datos','brand-subtitle'));brand.append(mark,brandText);top.append(brand);
  top.append(button('Papelera','button-secondary',loadTrash));
  if(back)top.append(button('←  Explorar','back',loadTables));
  root.append(top);
  const intro=el('section',undefined,'intro'); intro.append(el('div',back?'EXPLORADOR  /  '+back:'TU ESPACIO DE TRABAJO','eyebrow'),el('h1',title),el('p',subtitle,'intro-copy')); root.append(intro);
}
function catalogCard(title,description,badge,kind,action,iconName) {
  const b=button('', 'catalog-card', action); const icon=el('span',undefined,'card-icon '+kind);icon.setAttribute('aria-hidden','true');icon.append(createTableIcon(iconName||(kind==='view'?'bookmark':'table')));
  const body=el('span',undefined,'catalog-copy');body.append(el('strong',title),el('small',description));
  const right=el('span',undefined,'catalog-right');right.append(el('span',badge,'pill'),el('span','↗','arrow'));b.append(icon,body,right);return b;
}
function renderCatalog(data) {
  resetContentMode();internalNavigation.setCurrent(null);
  catalog=data;state=null;previousListing=null;root.replaceChildren();header('Tus datos, a la vista','Explora tus tablas y abre las vistas guardadas de tu espacio.');
  const searchWrap=el('div',undefined,'search-wrap');const search=el('input'); search.type='search';search.placeholder='Buscar tablas o vistas';search.setAttribute('aria-label','Buscar tablas o vistas');searchWrap.append(el('span','⌕','search-icon'),search);root.append(searchWrap);
  const sections=el('div',undefined,'sections');root.append(sections);
  function draw() {
    const q=search.value.trim().toLocaleLowerCase();sections.replaceChildren();
    const tables=data.tables.filter(t=>t.name.toLocaleLowerCase().includes(q));const views=(data.views||[]).filter(v=>`${v.name} ${v.baseId} ${v.table}`.toLocaleLowerCase().includes(q));
    const tableSection=el('section',undefined,'catalog-section');const tableHead=el('div',undefined,'section-heading');tableHead.append(el('h2','Tablas'),el('span',String(tables.length),'count'));tableSection.append(tableHead);
    if(!tables.length)tableSection.append(el('p',q?'No se encontraron tablas.':'No hay tablas disponibles.','empty'));
    for(const t of tables)tableSection.append(catalogCard(t.name,'Tabla de datos','TABLA','table',()=>openTable(t.name),t.icon));
    const viewSection=el('section',undefined,'catalog-section');const viewHead=el('div',undefined,'section-heading');viewHead.append(el('h2','Vistas guardadas'),el('span',String(views.length),'count'));viewSection.append(viewHead);
    if(!views.length)viewSection.append(el('p',q?'No se encontraron vistas.':'Pídele a Dot que cree una vista para verla aquí.','empty'));
    for(const v of views)viewSection.append(catalogCard(v.name,`${v.baseId} · ${v.table}`,label(v.type).toUpperCase(),'view',()=>v.savedViewId?openSavedView(v.savedViewId):openView(v.id)));
    sections.append(tableSection,viewSection);
  }
  search.addEventListener('input',draw);draw();
}
let tableSettingsOpening=false;
async function configureTable(data) {
 if(tableSettingsOpening)return;tableSettingsOpening=true;
 const table=data.physicalTable||data.table;
 try {
  const settings=await app.callServerTool({name:'list_ui_get',arguments:{table}});
  if(settings.isError)throw new Error('No se pudo abrir la configuración de la tabla.');
  openTableSettings({table,icon:settings.structuredContent?.config?.icon,save:async icon=>{
   const response=await app.callServerTool({name:'list_ui_configure',arguments:{table,config:{icon}}});
   if(response.isError)throw new Error(response.content?.find(c=>c.type==='text')?.text||'No se pudo guardar el icono.');
  }});
 }catch(error){root.append(el('p',error.message,'error'));}finally{tableSettingsOpening=false;}
}
function renderTable(data) {
  internalNavigation.setDestination({savedViewId:data.savedViewId,viewId:data.viewId,table:data.physicalTable||data.table});
  root.classList.remove('record-profile','typed-list','entry-form');
  state=data;root.replaceChildren();const isView=Boolean(data.viewId||data.savedViewId||data.visualData);header(data.table,isView?`Vista ${label(data.visualization?.type||data.view?.type).toLowerCase()} · ${data.total} registros`:`${data.total} registros en esta tabla`,isView?'VISTA':'TABLA');
  const toolbar=el('div',undefined,'toolbar');const summary=el('div',undefined,'summary');summary.append(el('span','●','live-dot'),el('span',data.visualData?`${data.total} entradas en esta vista`:`${data.rows.length} registros en esta página`));
  const toolbarControls=el('div',undefined,'pager');
  if(data.savedViewsCanSave)toolbarControls.append(button('Configurar tabla','button-secondary',()=>configureTable(data)));
  if(data.entryActions?.create)toolbarControls.append(button('Nueva entrada','button-secondary',()=>openEntryForm(data)));
  if(data.formTarget)toolbarControls.append(button('Crear vista','button-secondary',()=>call('agentbase_create_view_form',data.formTarget)));
  if(extensions.modelContext)toolbarControls.append(button('Usar en chat','button-secondary',()=>attachContext(data)));
  if(extensions.message)toolbarControls.append(button('Preguntar','button-secondary',()=>draftQuestion(data)));
  const reload=button('↻  Actualizar','button-secondary',()=>load(data.offset));toolbarControls.append(reload);toolbar.append(summary,toolbarControls);root.append(toolbar);
  if(data.savedNavigation&&data.savedViewsCanSave)root.append(drawSavedNavigation({data,el,button,request:async args=>{const response=await app.callServerTool({name:'saved_view_menu_set',arguments:args});if(response.isError||!response.structuredContent)throw new Error(response.content?.find(c=>c.type==='text')?.text||'No se pudo guardar el acceso.');data.savedNavigation=response.structuredContent.navigation;return response.structuredContent;}}));
  if(data.savedNotice){const notice=el('p',data.savedNotice,'saved-view-notice');notice.setAttribute('role','status');root.append(notice);}
  if(data.queryControls)root.append(drawListQueries({data,el,button,apply:(query,limit)=>call('agentbase_query_list',{...queryTarget(data),query,visualization:state.visualization,offset:0,limit}),reset:()=>call('agentbase_query_list',{...queryTarget(data),visualization:state.visualization,offset:0}),save:(query,limit,name,requestId)=>call('saved_view_create',{name,source:queryTarget(data),query,visualization:state.visualization,limit,requestId}),update:(query,limit)=>callAndOpenSaved(data.savedView,query,limit,state.visualization)}));
  if(data.queryControls)root.append(drawVisualControls({data,el,button,change:config=>changeVisualization(config)}));
  const presentation=data.listPresentation||{},layout={...presentation.layout,...(data.visualization?.titleField?{titleField:data.visualization.titleField}:{}),...(['table','cards'].includes(data.visualization?.type)?{mode:data.visualization.type}:{})};
  root.classList.add('typed-list');root.dataset.accent=layout.accent||'teal';root.dataset.density=layout.density||'comfortable';
  const fields=presentation.fields||[...new Set(data.rows.flatMap(r=>Object.keys(r)))].map(name=>({name,label:name,type:'text'}));
  if(fields.some(f=>f.type==='datetime'||f.format==='datetime')){const zone=el('small','Zona horaria: '+(layout.timeZone||'America/Mexico_City'),'timezone-note');root.append(zone);}
  const byName=new Map(fields.map(f=>[f.name,f]));
  const columns=(layout.columns||fields.map(f=>f.name)).map(name=>byName.get(name)).filter(f=>f&&!f.hidden&&(!f.technical||layout.showTechnicalFields));
  if(extensions.message)toolbarControls.insertBefore(button('Pedir un cambio','button-secondary',()=>draftListDesign(data)),reload);
  function card(row){
    const card=el('article',undefined,'listing-card');
    const selected=new Set(columns.map(f=>f.name));const usable=name=>selected.has(name)&&row[name]!=null&&row[name]!=='';
    const titleField=usable(layout.titleField)?layout.titleField:columns.find(f=>f.type==='text'&&usable(f.name))?.name;
    const top=el('div',undefined,'listing-card-top');top.append(el('h2',titleField?stringify(row[titleField]):'Entrada '+(row[data.recordKey||'id']??'')));
    const badges=el('div',undefined,'profile-badges');const used=new Set([titleField]);
    for(const name of layout.badgeFields||[])if(usable(name)){const field=byName.get(name);badges.append(fieldValue(row[name],{...field,format:field.format&&field.format!=='auto'?field.format:'badge'},layout));used.add(name);}top.append(badges);card.append(top);
    if(usable(layout.subtitleField)){card.append(el('p',stringify(row[layout.subtitleField]),'listing-subtitle'));used.add(layout.subtitleField);}
    const details=el('dl',undefined,'listing-details');
    const order=[...new Set([...(layout.highlights||[]),...columns.map(f=>f.name)])].filter(name=>selected.has(name)&&!used.has(name));
    let count=0;for(const name of order){const field=byName.get(name);if(layout.hideEmpty&&(row[name]==null||row[name]===''))continue;if(count++>=(layout.maxCardFields??6))break;const cell=el('div',undefined,(layout.highlights||[]).includes(name)?'listing-highlight':'');const dd=el('dd');dd.append(fieldValue(row[name],field,layout));cell.append(el('dt',field.label),dd);details.append(cell);}
    card.append(details);const action=recordAction(row,data);if(action)card.append(action);return card;
  }
  const visual=drawVisualBody({data,el,button,card,recordAction,change:config=>changeVisualization(config)});
  if(visual){const anchor=root.querySelector('.saved-navigation')||root.querySelector('.list-query-panel');const controls=root.querySelector('.visual-controls');if(anchor){if(controls)root.insertBefore(controls,anchor);root.insertBefore(visual,anchor);}else root.append(visual);}
  else if(!data.rows.length)root.append(el('div','No hay registros para mostrar.','empty-panel'));
  else if(data.view?.type==='kanban'&&data.groups){const board=el('div',undefined,'board');for(const [name,rows] of Object.entries(data.groups)){const col=el('section',undefined,'column');const heading=el('div',undefined,'column-head');heading.append(el('h2',name),el('span',String(rows.length),'count'));col.append(heading);for(const row of rows)col.append(card(row));board.append(col);}root.append(board);}
  else if(layout.mode==='cards'||layout.mode!=='table'&&data.view?.type==='list'){const list=el('div',undefined,'listing-cards');for(const row of data.rows)list.append(card(row));root.append(list);}
  else {const wrap=el('div',undefined,'table-wrap listing-table');const table=el('table');table.setAttribute('aria-label',data.table);const tr=el('tr');columns.forEach(f=>{const th=el('th',f.label);th.scope='col';tr.append(th);});const hasActions=data.rows.some(row=>row[data.recordKey||'id']!=null);if(hasActions)tr.append(el('th','Entrada'));const thead=el('thead');thead.append(tr);table.append(thead);const body=el('tbody');for(const row of data.rows){const r=el('tr');for(const field of columns){const cell=el('td',undefined,['number','currency','percent'].includes(field.format||field.type)?'numeric':'');cell.append(fieldValue(row[field.name],field,layout));r.append(cell);}if(hasActions){const cell=el('td');const action=recordAction(row,data);if(action)cell.append(action);r.append(cell);}body.append(r);}table.append(body);wrap.append(table);root.append(wrap);}
  if(data.visualData){root.append(el('p',`${data.total} entradas en el conjunto filtrado completo.`,'visual-caption'));return;}
  const foot=el('footer',undefined,'footer');const from=data.rows.length?data.offset+1:0;foot.append(el('span',`${from}–${Math.min(data.offset+data.rows.length,data.total)} de ${data.total}`,'page-count'));const controls=el('div',undefined,'pager');const prev=button('←  Anterior','button-secondary',()=>load(Math.max(0,data.offset-data.limit)));const next=button('Siguiente  →','button-secondary',()=>load(data.offset+data.limit));prev.disabled=data.offset===0;next.disabled=data.offset+data.limit>=data.total;controls.append(prev,next);foot.append(controls);root.append(foot);
}
function render(data){
  if(!data||data.saved&&data.view?.revision)return;
  resetContentMode();
  if(data.mode==='webhooks'){openWebhooksAdmin(data);return;}
  if(data.mode==='trash-records'){state=null;trashUI.renderRecords(data);return;}
  if(Array.isArray(data.trash)){renderTrash(data);return;}
  trashUI.leave();
  root.classList.remove('record-profile','typed-list','entry-form');
  if(data.entryForm){renderEntryForm(data.entryForm);return;}
  if(data.entrySaved){renderEntrySaved(data);return;}
  if(data.mode==='single'&&data.missing){state=data;root.replaceChildren();header('Entrada no disponible','La entrada fue eliminada o ya no pertenece a esta vista.','ENTRADA');root.append(button('Volver al listado','button-secondary',()=>previousListing?returnToCurrent(previousListing):loadTables()));if(!automaticRender)liveData.adopted();return;}
  if(data.mode==='single'&&data.row){renderSingle(data);return;}
  if(data.form){renderForm(data.form);return;}
  if(typeof data.restored==='boolean'){root.replaceChildren();header(data.restored?'Objeto restaurado':'Restauración cancelada',data.message||'La papelera conserva los objetos pendientes de recuperación.','PAPELERA');return;}
  if(data.created&&data.view){root.replaceChildren();header('Vista creada',data.view.name,'VISTAS');root.append(button('Abrir vista','button-secondary',()=>openView(data.view.id)));return;}
  if(Array.isArray(data.tables))renderCatalog(data);else if(Array.isArray(data.rows))renderTable(data);
}
async function call(name,args,preserveQueries=false){if(busy)return;liveData.beforeAction();busy=true;root.setAttribute('aria-busy','true');const previous=root.querySelector('.error');previous?.remove();try{const result=await app.callServerTool({name,arguments:args});if(result.isError||!result.structuredContent)throw new Error(result.content?.find(c=>c.type==='text')?.text||'No se pudieron cargar los datos.');if(preserveQueries){applyLiveData(result.structuredContent,false);liveData.adopted();}else render(result.structuredContent);return true;}catch(e){const warning=el('p',String(e.message||e),'error');warning.setAttribute('role','alert');root.append(warning);}finally{busy=false;root.removeAttribute('aria-busy');liveData.resume();}}
function changeVisualization(visualization){if(!state)return;return call('agentbase_query_list',{...queryTarget(state),query:state.query,limit:state.limit,offset:0,visualization},true);}
function load(offset){if(!state)return;const args={...queryTarget(state),visualization:state.visualization,offset,...(state.limit?{limit:state.limit}:{})};return state.queryControls||state.savedViewId?call('agentbase_query_list',{...args,query:state.query}):call(state.viewId?'agentbase_show_view':'agentbase_show_table',args);}
function queryTarget(data){return data.savedViewId?{savedViewId:data.savedViewId}:data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table};}
function openSavedView(savedViewId){state={savedViewId,offset:0};return load(0);}
async function callAndOpenSaved(view,query,limit,visualization){if(await call('saved_view_update',{id:view.id,expectedRevision:view.revision,query,limit,visualization}))return openSavedView(view.id);}
function openTable(table){state={table,offset:0};return load(0);}
function openView(viewId){state={viewId,offset:0};return load(0);}
function loadTables(){return call('agentbase_open_browser',{});}
async function attachContext(data){try{await extensions.modelContext.update({content:[{type:'text',text:data.mode==='single'?`AgentBase: entrada ${data.recordId} de ${data.table}.`:`AgentBase: ${data.viewId?'vista':'tabla'} ${data.table}. Total de registros: ${data.total}.` }],structuredContent:{source:'AgentBase',table:data.physicalTable||data.table,...(data.viewId?{viewId:data.viewId}:{}),...(data.mode==='single'?{recordId:data.recordId,row:data.row}:{})}});}catch{const warning=el('p','No se pudo añadir el contexto al chat.','error');warning.setAttribute('role','alert');root.append(warning);}}
async function draftQuestion(data){try{await extensions.message.send({role:'user',content:[{type:'text',text:data.mode==='single'?`Ayúdame a analizar la entrada ${data.recordId} de ${data.table} en AgentBase.`:`Ayúdame a analizar la ${data.viewId?'vista':'tabla'} ${data.table} de AgentBase.`}],_meta:{'openai/message':{target:'active',send:false}}});}catch{const warning=el('p','No se pudo preparar el borrador en el chat.','error');warning.setAttribute('role','alert');root.append(warning);}}
function previewCsv(file,text) {
  if (text.length > 5_000_000) throw new Error('El CSV supera el límite de 5 millones de caracteres.');
  const parsed=Papa.parse(text,{skipEmptyLines:true,preview:1001});
  if(parsed.errors.length) throw new Error('No se pudo interpretar el CSV: '+parsed.errors[0].message);
  let rows=parsed.data;
  if(rows[0]?.[0]==='$agentbase.csv.v1'&&rows.slice(1).every(row=>row[0]==='1'))rows=rows.map((row,index)=>row.slice(1).map(value=>index>0&&value==="'"?'':index>0&&/^'(['=+\-@\t\r])/.test(String(value))?String(value).slice(1):value));
  if(rows.some(row=>row.length>100))throw new Error('El CSV supera el límite de 100 columnas.');
  root.replaceChildren();header(file.name,'Vista previa de solo lectura · no se importa a AgentBase');
  if(!rows.length){root.append(el('div','El archivo está vacío.','empty-panel'));return;}
  const wrap=el('div',undefined,'table-wrap');const table=el('table');const head=el('thead');const headRow=el('tr');rows[0].forEach(v=>headRow.append(el('th',String(v))));head.append(headRow);table.append(head);
  const body=el('tbody');for(const values of rows.slice(1)){const row=el('tr');const count=Math.max(rows[0].length,values.length);for(let i=0;i<count;i++)row.append(el('td',String(values[i]??'')));body.append(row);}table.append(body);wrap.append(table);root.append(wrap);
  root.append(el('p',parsed.meta.truncated?'Mostrando hasta 1,000 filas.':`${Math.max(0,rows.length-1)} filas`,'page-count'));
}
async function processFile() {
  if(!connected||!pendingFile)return;
  const file=pendingFile;pendingFile=null;
  try {
    if(!file.name.toLowerCase().endsWith('.csv'))throw new Error('Solo se admiten archivos CSV.');
    if(!extensions.resources)throw new Error('Este anfitrión no permite abrir archivos con esta aplicación.');
    const result=await extensions.resources.read({uri:file.resourceUri,representation:'text'});
    const content=result.contents?.[0];if(!content)throw new Error('El archivo no contiene datos.');
    let text;if('text' in content)text=content.text;else if('blob' in content){if(content.blob.length>7_000_000)throw new Error('El CSV supera el tamaño permitido.');const bytes=Uint8Array.from(atob(content.blob),c=>c.charCodeAt(0));text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}else throw new Error('El formato del archivo no es compatible.');
    previewCsv(file,text);
  }catch(e){root.replaceChildren(el('p',String(e.message||e),'error'));}
}
function processDeepLink() {
  if(!connected||pendingFile)return;
  const link=extensions.deepLink.getCurrent();const raw=link?.url;if(!raw||raw==='/'||raw===lastDeepLink)return;
  try{const url=new URL(raw,'https://agentbase.invalid');if(url.origin!=='https://agentbase.invalid'||url.search||url.hash)throw new Error();const match=url.pathname.match(/^\/(tables|views)\/([A-Za-z0-9_-]{1,128})$/);if(!match)throw new Error();lastDeepLink=raw;if(match[1]==='tables')openTable(match[2]);else openView(match[2]);}catch{root.replaceChildren(el('p','El enlace no corresponde a una tabla o vista válida.','error'));}
}
app.addEventListener('toolinput',({arguments:args})=>{if(args?.file?.name&&args.file.resourceUri){pendingFile=args.file;void processFile();}});
app.addEventListener('hostcontextchanged',()=>{applyHostTheme(app.getHostContext());processDeepLink();});
app.ontoolresult=result=>{applyHostTheme(app.getHostContext());render(result.structuredContent);processDeepLink();};
app.connect().then(()=>{applyHostTheme(app.getHostContext());connected=true;void internalNavigation.start().then(installAdminShortcuts);void processFile();processDeepLink();}).catch(()=>{root.replaceChildren(el('p','No se pudo conectar el explorador.','error'));});

function renderTrash(data) {state=null;trashUI.renderList(data);}

function loadTrash(){return call('trash_list',{});}

function renderForm(config) {
  state=null;root.replaceChildren();const isView=config.kind==='view';
  header(isView?'Crear una vista':'Restaurar un objeto',isView?`Configura la vista de ${config.baseId}.${config.table}. Se guarda al pulsar Crear vista.`:'Selecciona un objeto recuperable. Se comprobarán los permisos y los conflictos al restaurar.','FORMULARIO');
  const form=el('form',undefined,'list-card');form.style.maxWidth='720px';
  const controls=new Map();
  for(const [name,spec] of Object.entries(config.schema.properties)) {
    const field=el('div',undefined,'record-field');field.style.marginBottom='20px';
    const id='field-'+name;
    const title=el('label',spec.title||name);title.htmlFor=id;field.append(title);
    if(spec.type==='array') {
      const choices=el('div');choices.id=id;const boxes=[];
      for(const value of spec.items.enum||[]){const line=el('label');line.style.display='inline-flex';line.style.alignItems='center';line.style.marginRight='16px';const input=el('input');input.type='checkbox';input.style.width='18px';input.style.height='24px';input.value=value;input.checked=(spec.default||[]).includes(value);line.append(input,document.createTextNode(value));choices.append(line);boxes.push(input);}
      controls.set(name,()=>boxes.filter(box=>box.checked).map(box=>box.value));field.append(choices);
    } else if(spec.oneOf) {
      const select=el('select');select.id=id;select.name=name;select.style.cssText='padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);width:100%';
      for(const option of spec.oneOf){const node=el('option',option.title+(option.description?' · '+option.description:''));node.value=option.const;select.append(node);}if(spec.default!==undefined)select.value=spec.default;
      select.required=(config.schema.required||[]).includes(name);controls.set(name,()=>select.value);field.append(select);
    } else {
      const input=el('input');input.id=id;input.name=name;input.type='text';input.required=(config.schema.required||[]).includes(name);if(spec.maxLength)input.maxLength=spec.maxLength;if(spec.minLength)input.minLength=spec.minLength;input.value=spec.default||'';
      if(spec['x-openai-suggestions']){const list=el('datalist');list.id=id+'-suggestions';for(const option of spec['x-openai-suggestions']){const node=el('option');node.value=option.const;list.append(node);}input.setAttribute('list',list.id);field.append(list);}
      controls.set(name,()=>input.value);field.append(input);
    }
    form.append(field);
  }
  const actions=el('div',undefined,'pager');const submit=button(isView?'Crear vista':'Restaurar objeto','button-secondary',()=>{});submit.type='submit';actions.append(submit,button('Cancelar','button-secondary',loadTables));form.append(actions);
  form.onsubmit=async event=>{event.preventDefault();const data=Object.fromEntries([...controls].map(([key,read])=>[key,read()]));submit.disabled=true;const ok=await call(isView?'agentbase_submit_view_form':'trash_restore',isView?{baseId:config.baseId,table:config.table,...data}:{id:data.id});if(!ok)submit.disabled=false;};
  root.append(form);
}

function recordAction(row,data) {
  const id=row[data.recordKey||'id'];
  if(typeof id!=='string'&&typeof id!=='number')return null;
  const name=row[data.visualization?.titleField||data.listPresentation?.layout.titleField]??row.nombre??row.name??row.title??id;
  const action=button('Ver entrada','button-secondary record-open',()=>{
    previousListing=data;
    void call('agentbase_show_record',{...(data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table}),recordId:id});
  });
  action.setAttribute('aria-label',`Ver entrada: ${name}`);
  return action;
}

function fieldValue(value,field,layout) {
  const formatted=formatRecordValue(value,field,layout);
  if(formatted.kind==='link'){
    const link=el('a',formatted.text+(formatted.external?' ↗':''),'field-link');link.href=formatted.href;
    if(formatted.external){link.target='_blank';link.rel='noopener noreferrer';}return link;
  }
  if(formatted.kind==='json'){
    const details=el('details',undefined,'field-json');details.append(el('summary','Ver datos estructurados'),el('pre',formatted.text));return details;
  }
  if(formatted.kind==='tags'){
    const tags=el('div',undefined,'field-tags');for(const text of formatted.items)tags.append(el('span',text,'field-tag'));return tags;
  }
  if(formatted.kind==='badge'||formatted.kind==='boolean')return el('span',(formatted.kind==='boolean'?(formatted.yes?'✓ ':'— '):'')+formatted.text,'field-badge tone-'+formatted.color);
  if(formatted.kind==='rating'){
    const rating=el('div',undefined,'field-rating');rating.setAttribute('aria-label',formatted.text);
    const stars=el('span','★'.repeat(Math.round(formatted.value))+'☆'.repeat(Math.max(0,formatted.max-Math.round(formatted.value))));stars.setAttribute('aria-hidden','true');rating.append(stars,el('small',formatted.text));return rating;
  }
  if(formatted.kind==='date'){const time=el('time',formatted.text);time.dateTime=formatted.iso;return time;}
  const node=el(formatted.kind==='long_text'?'p':'span',formatted.text,'field-value value-'+formatted.kind);
  if(formatted.detail)node.append(el('small',formatted.detail,'currency-code'));return node;
}
async function draftListDesign(data){
 try{await extensions.message.send({role:'user',content:[{type:'text',text:`Quiero personalizar el listado de ${data.table} (tabla física ${data.physicalTable||data.table}${data.viewId?', vista '+data.viewId:''}). Consulta list_ui_get y guarda los cambios con list_ui_configure, sin modificar datos, la definición de vistas guardadas ni el diseño single. También puedes ajustar búsqueda, filtros y orden mediante queryControls y visualizaciones con visualization (kanban, bar, donut, calendar). Si es una vista guardada usa saved_view_get y saved_view_update con visualization y expectedRevision para cambiar solo esa vista. Mis cambios: `}],_meta:{'openai/message':{target:'active',send:false}}});}catch{root.append(el('p','No se pudo preparar la solicitud. Puedes pedírselo directamente a Dot.','error'));}
}
function renderSingle(data) {
  internalNavigation.setDestination({savedViewId:data.savedViewId,viewId:data.viewId,table:data.physicalTable||data.table});
  state=data;root.replaceChildren();root.classList.add('record-profile');
  const presentation=data.presentation||{},layout=presentation.layout||{};
  root.dataset.accent=layout.accent||'teal';root.dataset.density=layout.density||'comfortable';
  const fields=presentation.fields||Object.keys(data.row).map(name=>({name,label:name,type:'text'}));
  const byName=new Map(fields.map(f=>[f.name,f]));
  const usable=field=>field&&!field.hidden&&(!layout.hideEmpty||!(data.row[field.name]===null||data.row[field.name]===undefined||data.row[field.name]===''));
  const top=el('div',undefined,'profile-topbar');
  const back=button('← Volver al listado','profile-back',()=>{if(previousListing)void returnToCurrent(previousListing);else if(data.viewId)void openView(data.viewId);else void openTable(data.table);});
  top.append(back,el('span',data.collectionTitle,'profile-breadcrumb'));
  if(fields.some(f=>f.type==='datetime'||f.format==='datetime'))top.append(el('small',layout.timeZone||'America/Mexico_City','timezone-note'));
  const actions=el('div',undefined,'profile-actions');
  if(extensions.message)actions.append(button('Pedir un cambio','button-secondary',async()=>{
    try{await extensions.message.send({role:'user',content:[{type:'text',text:`Quiero personalizar el diseño de las fichas de ${data.collectionTitle} (tabla ${data.table}). Cambia su presentación sin modificar los datos. Mis cambios: `}],_meta:{'openai/message':{target:'active',send:false}}});}catch{root.append(el('p','No se pudo preparar la solicitud. Puedes pedírselo directamente a Dot.','error'));}
  }));
  if(data.entryActions?.edit)actions.append(button('Editar entrada','button-secondary',()=>openEntryForm(data,data.recordId)));
  if(extensions.modelContext)actions.append(button('Usar en chat','button-secondary',()=>attachContext(data)));
  actions.append(button('↻ Actualizar','button-secondary',()=>call('agentbase_show_record',{...(data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table}),recordId:data.recordId})));
  top.append(actions);root.append(top);
  const article=el('article',undefined,'profile-article');article.setAttribute('aria-label',`Entrada ${data.recordId}`);
  const hero=el('header',undefined,'profile-hero');
  const eyebrow=el('div',undefined,'profile-eyebrow');eyebrow.append(el('span',data.collectionTitle),el('span',`#${data.recordId}`,'profile-id'));hero.append(eyebrow);
  const headline=el('div',undefined,'profile-headline');
  const titleField=byName.get(layout.titleField),title=usable(titleField)?stringify(data.row[layout.titleField]):(data.presentation?`Entrada ${data.recordId}`:data.title);
  headline.append(el('h1',title));
  const badges=el('div',undefined,'profile-badges');const used=new Set([layout.titleField,layout.subtitleField]);
  for(const name of layout.badgeFields||[]){const field=byName.get(name);if(usable(field)){badges.append(fieldValue(data.row[name],{...field,format:field.format&&field.format!=='auto'?field.format:'badge'},layout));used.add(name);}}
  headline.append(badges);hero.append(headline);
  const subtitle=byName.get(layout.subtitleField);if(usable(subtitle))hero.append(el('p',stringify(data.row[subtitle.name]),'profile-subtitle'));
  const metrics=el('div',undefined,'profile-metrics');
  for(const name of layout.highlights||[]){const field=byName.get(name);if(!usable(field))continue;used.add(name);const metric=el('div',undefined,'profile-metric');metric.append(el('span',field.label,'metric-label'),fieldValue(data.row[name],field,layout));metrics.append(metric);}
  if(metrics.childNodes.length)hero.append(metrics);article.append(hero);
  const available=fields.filter(f=>usable(f)&&!used.has(f.name)&&!f.technical);
  const consumed=new Set();const sections=el('div',undefined,'profile-sections');
  function section(title,names){
    const selected=names.map(name=>byName.get(name)).filter(f=>available.includes(f)&&!consumed.has(f.name));if(!selected.length)return;
    const card=el('section',undefined,'profile-section');card.append(el('h2',title));const dl=el('dl',undefined,'profile-fields');
    for(const field of selected){consumed.add(field.name);const line=el('div',undefined,'profile-field'+(field.fullWidth||['long_text','json'].includes(field.type)||['long_text','json'].includes(field.format)?' full-width':''));const dd=el('dd');dd.append(fieldValue(data.row[field.name],field,layout));line.append(el('dt',field.label),dd);if(field.description)line.append(el('p',field.description,'field-help'));dl.append(line);}
    card.append(dl);sections.append(card);
  }
  for(const group of layout.sections||[])section(group.title,group.fields);
  section(layout.sections?.length?'Más información':'Detalles',available.map(f=>f.name));article.append(sections);
  if(layout.showTechnicalFields){const technical=fields.filter(f=>f.technical&&usable(f));if(technical.length){const details=el('details',undefined,'profile-technical');details.append(el('summary','Datos del registro'));for(const field of technical){const line=el('div');line.append(el('span',field.label),fieldValue(data.row[field.name],field,layout));details.append(line);}article.append(details);}}
  root.append(article);
}

function openEntryForm(data,recordId){entryReturn=data;return call('agentbase_entry_form',{...(data.viewId?{viewId:data.viewId}:{table:data.physicalTable||data.table}),...(recordId===undefined?{}:{recordId})});}
function renderEntryForm(config){
 state={entryForm:config};drawEntryForm({config,root,el,button,cancel:()=>{if(entryReturn)void returnToCurrent(entryReturn);else config.viewId?openView(config.viewId):openTable(config.table);},customize:async()=>{
  try{await extensions.message.send({role:'user',content:[{type:'text',text:`Quiero personalizar el formulario de crear y editar entradas de ${config.collectionTitle} (tabla física ${config.table}). Consulta form_ui_get y guarda su diseño con form_ui_configure sin cambiar datos ni validaciones. Mis cambios: `}],_meta:{'openai/message':{target:'active',send:false}}});}catch{root.append(el('p','No se pudo preparar el borrador.','error'));}
 },submit:async data=>{
  const result=await app.callServerTool({name:'agentbase_submit_entry',arguments:{token:config.token,data}});
  if(result.isError||!result.structuredContent)throw new Error(result.content?.find(c=>c.type==='text')?.text||'No se pudo guardar. Tu borrador se conserva.');
  if(result.structuredContent.entrySaved)render(result.structuredContent);return result.structuredContent;
 }});
}
function renderEntrySaved(data){
 state=data;root.replaceChildren();const card=el('section',undefined,'entry-success');const status=el('div','✓ Guardado','eyebrow');status.setAttribute('role','status');card.append(status,el('h1',data.created?'Entrada creada':'Cambios guardados'),el('p',`Entrada #${data.recordId}. Los cambios ya están guardados en AgentBase.`,'intro-copy'));
 const actions=el('div',undefined,'pager');actions.append(button('Volver al listado','button-secondary',()=>data.viewId?openView(data.viewId):openTable(data.table)));if(!data.viewId)actions.append(button('Ver entrada','button-secondary',()=>call('agentbase_show_record',{table:data.table,recordId:data.recordId})));if(data.created)actions.append(button('Crear otra entrada','button-secondary',()=>openEntryForm(data)));card.append(actions);root.append(card);
}

// Track explicit renders separately from background refreshes; stale responses cannot replace a new screen.
for(const [get,set] of [
 [()=>renderTable,fn=>{renderTable=fn;}],[()=>renderSingle,fn=>{renderSingle=fn;}],
 [()=>renderCatalog,fn=>{renderCatalog=fn;}],[()=>renderEntryForm,fn=>{renderEntryForm=fn;}],
 [()=>renderEntrySaved,fn=>{renderEntrySaved=fn;}],[()=>renderForm,fn=>{renderForm=fn;}],
 [()=>renderTrash,fn=>{renderTrash=fn;}],[()=>previewCsv,fn=>{previewCsv=fn;}],
]){const draw=get();set((...args)=>{const result=draw(...args);if(!automaticRender)liveData.adopted();return result;});}

function panelStyle(id,css){if(document.getElementById(id))return;const style=document.createElement('style');style.id=id;style.textContent=css;document.head.append(style);}
function openWebhooksAdmin(data){resetContentMode('webhooks-admin');internalNavigation.setCurrent('admin:webhooks');state={webhooksAdmin:true};panelStyle('agentbase-webhooks-css',webhooksCss);mountWebhooks(root,app,data,()=>{void loadTables();});}
async function installAdminShortcuts(){
 try{
  const response=await app.callServerTool({name:'auth_whoami',arguments:{}}),p=response.structuredContent?.principal,perms=p?.permissions;
  if(!p||!(p.isRootAdmin||(perms?.actions.includes('admin')&&perms.allowedBases.includes('*')&&perms.allowedTables.includes('*')&&!perms.tableRules.length)))return;
  const sidebar=document.querySelector('.agentbase-sidebar');if(!sidebar)return;
  for(const [kind,title,tool,mount] of [['users','Usuarios y accesos','agentbase_users_list',mountUsers],['webhooks','Webhooks','agentbase_webhooks_list',null]]){
   if(sidebar.querySelector(`[data-admin-shortcut="${kind}"]`))continue;
   const shortcut=button(title,'internal-nav-item',async()=>{try{
    const r=await app.callServerTool({name:tool,arguments:{}});if(r.isError)throw new Error('No tienes permiso para gestionar esta sección.');
    if(kind==='webhooks'){openWebhooksAdmin(r.structuredContent);return;}
    // Ordinary selectors inside @scope exclude its root; anchor the standalone root rules explicitly.
    resetContentMode('ua-root');internalNavigation.setCurrent('admin:users');state={usersAdmin:true};panelStyle('agentbase-users-css','@scope (.ua-root){'+usersCss.replace(/:root|\.ua-root\b/g,':scope')+':scope{color-scheme:inherit}}');mount(root,app,r.structuredContent,()=>{void loadTables();});
   }catch(e){root.replaceChildren(el('p',e.message,'error'));}});
   shortcut.replaceChildren();
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 20 20');svg.setAttribute('aria-hidden','true');svg.classList.add('internal-nav-icon');
    const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',kind==='users'?'M13 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0M4 18v-2a6 6 0 0 1 12 0v2':'M8 5H5a3 3 0 0 0 0 6h3M12 9h3a3 3 0 0 1 0 6h-3M7 13l6-6');path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.4');path.setAttribute('stroke-linecap','round');svg.append(path);
    shortcut.append(svg,el('span',title));shortcut.dataset.navigationKey='admin:'+kind;
    shortcut.dataset.adminShortcut=kind;shortcut.title=title;shortcut.setAttribute('aria-label',title);sidebar.append(shortcut);
  }
 }catch{}
}
