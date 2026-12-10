export function createInternalNavigation({root,app,el,button,open,home,onData=()=>{},onReady=()=>{},onRevoked=()=>{}}){
 const shell=el('div',undefined,'agentbase-shell');const aside=el('aside',undefined,'agentbase-sidebar');aside.setAttribute('aria-label','Navegación de AgentBase');
 root.before(shell);shell.append(aside,root);root.classList.add('agentbase-content');
 const brand=el('div','AgentBase','internal-brand');const status=el('p','Conectando navegación…','navigation-connection');status.setAttribute('role','status');
 const nav=el('nav');nav.setAttribute('aria-label','Vistas y accesos');const browse=button('Todos los datos','internal-nav-home',()=>{setCurrent(null);home();});
 aside.append(brand,browse,status,nav);
 const narrow=window.matchMedia('(max-width:700px)');
 const edge=button('','navigation-edge',()=>setCollapsed(shell.dataset.navigationCollapsed!=='true',true));
 aside.id='agentbase-internal-navigation';edge.setAttribute('aria-controls',aside.id);aside.append(edge);
 browse.textContent='';browse.append(icon('home',{home:'M2 9l8-7 8 7 M4 8v10h12V8 M8 18v-7h4v7'}),el('span','Todos los datos'));browse.title='Todos los datos';browse.setAttribute('aria-label','Todos los datos');
 const preferenceKey=()=>`agentbase.navigation.collapsed.${narrow.matches?'narrow':'wide'}`;
 function setCollapsed(collapsed,remember=false){
  if(collapsed&&aside.contains(document.activeElement))edge.focus({preventScroll:true});
  aside.hidden=false;shell.dataset.navigationCollapsed=String(collapsed);
  edge.setAttribute('aria-expanded',String(!collapsed));
  edge.setAttribute('aria-label',collapsed?'Expandir barra lateral de AgentBase':'Contraer barra lateral de AgentBase');
  edge.title=collapsed?'Expandir barra lateral':'Contraer barra lateral';
  if(remember)try{localStorage.setItem(preferenceKey(),String(collapsed));}catch{}
 }
 function restoreNavigation(){let choice=null;try{choice=localStorage.getItem(preferenceKey());}catch{}setCollapsed(choice==='true'?true:choice==='false'?false:narrow.matches);}
 narrow.addEventListener('change',restoreNavigation);restoreNavigation();
 let stream=null,stopped=false,opening=false,retry=null,attempt=0,updates=0,selected=null,lastData=null,activeDestination=null;
 function icon(name,paths){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 20 20');svg.setAttribute('aria-hidden','true');svg.classList.add('internal-nav-icon');const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',paths[name]||paths.table);path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.33');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');svg.append(path);return svg;}
 function markCurrent(key){selected=key;browse.setAttribute('aria-current',key===null?'page':'false');for(const node of aside.querySelectorAll('[data-navigation-key]'))node.setAttribute('aria-current',node.dataset.navigationKey===key?'page':'false');}
 function setCurrent(key){activeDestination=null;markCurrent(key);}
 function setDestination(destination){
  activeDestination=destination;
  const destinationKey=value=>value?.savedViewId?'saved:'+value.savedViewId:value?.viewId?'view:'+value.viewId:value?.table?'table:'+value.table:null;
  const represented=new Set((lastData?.menus||[]).map(m=>m.destination.savedViewId).filter(Boolean));
  const entries=[...(lastData?.menus||[]).map(m=>[m.slug,m.destination]),...(lastData?.views||[]).filter(v=>!represented.has(v.id)).map(v=>[v.id,v.destination]),...(lastData?.tables||[]).map(t=>['table:'+t.name,t.destination])];
  const matches=entries.filter(([,target])=>destinationKey(target)===destinationKey(destination));
  markCurrent(matches.find(([key])=>key===selected)?.[0]??matches[0]?.[0]??destination.savedViewId??destination.viewId??('table:'+destination.table));
 }
 function draw(data){lastData=data;nav.replaceChildren();
  function item(title,key,destination,kind){const b=button('','internal-nav-item',()=>{setCurrent(key);open(destination);});b.title=title;b.setAttribute('aria-label',title);b.dataset.navigationKey=key;b.setAttribute('aria-current',selected===key?'page':'false');b.append(icon(kind,data.icons),el('span',title));return b;}
  nav.append(el('h2','Accesos'));
  if(!data.menus.length)nav.append(el('p','Publica un acceso desde una vista guardada.','navigation-empty'));
  for(const m of data.menus)nav.append(item(m.title,m.slug,m.destination,m.icon));
  const represented=new Set(data.menus.map(m=>m.destination.savedViewId).filter(Boolean));
  const views=data.views.filter(v=>!represented.has(v.id));
  if(views.length){nav.append(el('h2','Vistas guardadas'));for(const v of views)nav.append(item(v.name,v.id,v.destination,'bookmark'));}
  const tables=el('details',undefined,'internal-tables');const summary=el('summary');summary.title='Tablas';summary.setAttribute('aria-label','Tablas');summary.append(icon('table',data.icons),el('span','Tablas'));tables.append(summary);for(const t of data.tables)tables.append(item(t.name,'table:'+t.name,t.destination,'table'));nav.append(tables);if(activeDestination)setDestination(activeDestination);else markCurrent(selected);
 }
 function disconnected(){stream?.close();stream=null;if(stopped)return;status.textContent='Reconectando navegación…';if(!retry)retry=setTimeout(()=>{retry=null;void connect();},Math.min(30_000,1000*2**Math.min(attempt++,5)));}
 async function connect(){if(stopped||opening)return;opening=true;try{
  const response=await app.callServerTool({name:'agentbase_navigation_connect',arguments:{}});
  const url=response._meta?.navigationStream?.url;if(response.isError||!url)throw new Error('Canal no disponible');
  if(stopped)return;
  stream=new EventSource(url);
  stream.addEventListener('data_changed',event=>{try{const data=JSON.parse(event.data);if(typeof data.table==='string')onData(data.table);}catch{disconnected();}});
  stream.addEventListener('data_ready',()=>onReady());
  stream.addEventListener('navigation',event=>{try{const data=JSON.parse(event.data);draw(data);attempt=0;updates++;status.textContent=updates===1?'En vivo · sin polling':`En vivo · actualización ${updates-1}`;status.dataset.updates=String(updates);}catch{disconnected();}});
  stream.addEventListener('renew',()=>{stream?.close();stream=null;void connect();});
  stream.addEventListener('revoked',()=>{stop();onRevoked();nav.replaceChildren();status.textContent='Conexión cerrada: revisa tus permisos.';});
  stream.onerror=disconnected;
 }catch{disconnected();}finally{opening=false;}}
 function stop(){stopped=true;stream?.close();clearTimeout(retry);retry=null;}
 setCurrent(null);window.addEventListener('pagehide',stop);return {start:connect,stop,setCurrent,setDestination};
}
