const labels = { read:'Leer datos', create:'Crear registros', update:'Editar registros', delete:'Enviar a papelera', schema:'Cambiar estructura', sql:'Ejecutar SQL', events:'Recibir eventos', automations:'Gestionar automatizaciones', admin:'Administrar accesos' };
const roles = { read_only:'Solo lectura', read_write:'Lectura y escritura', admin:'Administrador', custom:'Personalizado' };
const types = { human:'Usuario final', mcp_client:'Cliente MCP', legacy:'Sin clasificar' };
const el = (tag, text, cls) => { const n=document.createElement(tag); if(text!==undefined)n.textContent=text; if(cls)n.className=cls; return n; };
const button = (text, fn, cls='') => { const b=el('button',text,cls); b.type='button'; b.onclick=fn; return b; };
const field = (title, control, help) => { const l=el('label',undefined,'ua-field'); l.append(el('span',title),control); if(help)l.append(el('small',help)); return l; };
const input = (value='', type='text') => { const n=el('input'); n.type=type; n.value=value; return n; };
const select = (options,value) => { const s=el('select'); for(const [v,text]of Object.entries(options)){const o=el('option',text);o.value=v;s.append(o);}s.value=value;return s; };
const localDate = (value) => { if(!value)return ''; const d=new Date(value); return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16); };

async function confirmAction(message,owner) {
  return new Promise(resolve=>{const d=el('dialog',undefined,'ua-token');d.setAttribute('aria-label','Confirmar cambio');d.append(el('h2','Confirmar cambio'),el('p',message));const row=el('div',undefined,'ua-actions');row.append(button('Cancelar',()=>d.close()),button('Confirmar',()=>d.close('yes'),'ua-primary'));d.append(row);d.onclose=()=>{const accepted=d.returnValue==='yes';d.remove();resolve(accepted);};owner.append(d);d.showModal();});
}

export function mountUsers(root, app, initial, close) {
  let data=initial, selected=null, search='', kind='all', busy=false, dirty=false;
  const call = async(name,args={}) => { const r=await app.callServerTool({name,arguments:args}); if(r.isError)throw new Error(r.content?.find(c=>c.type==='text')?.text||'No se pudo completar la operación.'); return r; };
  root.classList.add('ua-root'); root.replaceChildren();
  const confirm=message=>confirmAction(message,root);
  const header=el('header',undefined,'ua-header');
  const heading=el('div');heading.append(el('div','AGENTBASE · ADMINISTRACIÓN','ua-eyebrow'),el('h1','Usuarios y accesos'),el('p','Gestiona quién puede entrar y qué puede hacer sobre tus datos.'));
  const actions=el('div',undefined,'ua-actions');
  const refresh=button('Actualizar',()=>run(async()=>{if(dirty&&!await confirm('¿Descartar el borrador y actualizar?'))return;await reload();selected=null;drawList();drawEditor();}));
  actions.append(refresh,button('Nueva identidad',async()=>{if(dirty&&!await confirm('¿Descartar el borrador?'))return;selected=null;drawEditor(true);},'ua-primary'));
  if(close)actions.append(button('Volver a los datos',close));
  header.append(heading,actions);root.append(header);
  const status=el('p',undefined,'ua-status');status.setAttribute('role','status');root.append(status);
  const layout=el('div',undefined,'ua-layout'),aside=el('aside',undefined,'ua-aside'),editor=el('section',undefined,'ua-editor');
  const searchInput=input('','search');searchInput.placeholder='Buscar por nombre o descripción';searchInput.setAttribute('aria-label','Buscar identidades');searchInput.oninput=()=>{search=searchInput.value.toLowerCase();drawList();};
  const filter=select({all:'Todos los tipos',...types},'all');filter.setAttribute('aria-label','Filtrar por tipo');filter.onchange=()=>{kind=filter.value;drawList();};
  const count=el('p',undefined,'ua-count'),list=el('div',undefined,'ua-list');aside.append(searchInput,filter,count,list);layout.append(aside,editor);root.append(layout);
  function announce(text,error=false){status.textContent=text;status.className='ua-status'+(error?' ua-error':'');}
  async function run(fn){if(busy)return;busy=true;root.setAttribute('aria-busy','true');for(const b of root.querySelectorAll('button'))b.disabled=true;try{await fn();}catch(e){announce(e.message,true);}finally{busy=false;root.removeAttribute('aria-busy');for(const b of root.querySelectorAll('button'))b.disabled=false;}}
  async function reload(){const r=await call('agentbase_users_list');data=r.structuredContent;}
  async function choose(u){if(dirty&&!await confirm('¿Descartar los cambios sin guardar?'))return;selected=u;drawList();drawEditor();}
  function drawList(){list.replaceChildren();const users=data.users.filter(u=>(kind==='all'||(u.identityType||'legacy')===kind)&&`${u.name} ${u.description||''}`.toLowerCase().includes(search));count.textContent=`${users.length} de ${data.users.length} identidades`;
    for(const u of users){const b=button('',()=>choose(u),'ua-person'+(selected?.id===u.id?' ua-selected':''));const expired=u.expiresAt&&Date.parse(u.expiresAt)<=Date.now();b.append(el('strong',u.name),el('span',`${types[u.identityType||'legacy']} · ${roles[u.role]}`),el('small',!u.enabled?'Pausado':expired?'Caducado':'Activo'));list.append(b);}if(!users.length)list.append(el('p','No hay identidades con este filtro.'));
  }
  function tokensDialog(token){
    const dialog=el('dialog',undefined,'ua-token');dialog.setAttribute('aria-label','Guarda el token ahora');dialog.append(el('h2','Guarda el token ahora'),el('p','Se muestra una sola vez. Úsalo como Bearer token en la conexión MCP o API. No se puede recuperar después.'));
    const value=el('textarea');value.value=token;value.readOnly=true;value.setAttribute('aria-label','Token recién emitido');value.spellcheck=false;dialog.append(value);
    const row=el('div',undefined,'ua-actions');row.append(button('Seleccionar token',()=>{value.focus();value.select();}),button('Ya lo guardé',()=>dialog.close(),'ua-primary'));dialog.append(row);dialog.onclose=()=>{value.value='';dialog.remove();};root.append(dialog);dialog.showModal();
  }
  function drawEditor(creating=false){
    dirty=false;editor.replaceChildren();
    if(!selected&&!creating){editor.append(el('h2','Personas y conexiones, con permisos explícitos'),el('p','Selecciona una identidad para editarla o crea una nueva.'),el('p','Los usuarios finales pueden iniciar sesión en la web. Los clientes MCP son identidades de servicio para conectar agentes o aplicaciones.'),el('h3','Roles disponibles'));
      for(const [key,title]of Object.entries(roles)){const card=el('div',undefined,'ua-role-card');card.append(el('strong',title),el('p',key==='read_only'?'Consultar datos y recibir eventos.':key==='read_write'?'Consultar, crear, editar, enviar a papelera y recibir eventos.':key==='admin'?'Administrar datos, estructura y accesos. La administración de identidades requiere alcance global.':'Elegir acciones y reglas específicas por tabla.'));editor.append(card);}editor.append(el('p','Las identidades anteriores aparecen «Sin clasificar» y mantienen sus permisos.'));return;
    }
    const u=selected,defaults=structuredClone(u?.permissions||data.roles.find(r=>r.role==='read_only').permissions);
    editor.append(el('h2',u?u.name:'Nueva identidad'));
    const form=el('form');form.oninput=()=>{dirty=true;};
    const grid=el('div',undefined,'ua-grid'),name=input(u?.name||''),type=select(types,u?.identityType||'human'),role=select(roles,u?.role||'read_only'),description=input(u?.description||''),expires=input(localDate(u?.expiresAt),'datetime-local'),enabled=input('','checkbox'),password=input('','password');
    name.required=true;name.minLength=2;name.maxLength=64;name.pattern='[A-Za-z0-9][A-Za-z0-9._@-]{1,63}';name.disabled=Boolean(u);description.maxLength=300;enabled.checked=u?.enabled??true;password.minLength=8;password.maxLength=128;password.autocomplete='new-password';
    grid.append(field('Nombre de acceso',name,'De 2 a 64 caracteres: letras, números, . _ @ -'),field('Tipo de identidad',type),field('Rol',role),field('Descripción',description),field('Caducidad',expires,'Hora local. Vacío significa sin caducidad.'),field('Acceso habilitado',enabled));
    const passwordField=field(u?'Nueva contraseña (opcional)':'Contraseña web (opcional)',password,u?'Vacío conserva la contraseña actual.':'Solo para iniciar sesión en la web; mínimo 8 caracteres.');grid.append(passwordField);const showPassword=()=>{passwordField.hidden=type.value!=='human';if(passwordField.hidden)password.value='';};type.onchange=()=>{dirty=true;showPassword();};showPassword();form.append(grid);
    form.append(el('h3','Acciones permitidas'));
    const checks=el('div',undefined,'ua-checks'),actionInputs={};for(const a of data.actions){const c=input('','checkbox');c.checked=defaults.actions.includes(a);actionInputs[a]=c;checks.append(field(labels[a]||a,c));}form.append(checks);
    const scope=el('div',undefined,'ua-grid'),bases=input(defaults.allowedBases.join(', ')),tables=input(defaults.allowedTables.join(', ')),raw=input('','checkbox');raw.checked=defaults.allowRawSql;
    scope.append(field('Bases permitidas',bases,'Separadas por comas. * permite todas; vacío no permite ninguna.'),field('Tablas permitidas',tables,'Nombre físico o base.tabla. * permite todas; vacío no permite ninguna.'),field('Permitir SQL directo',raw,'También requiere la acción SQL.'));form.append(scope);
    form.append(el('h3','Reglas por tabla'),el('p','Una regla específica sustituye las acciones generales de esa tabla, dentro de las bases permitidas. Una regla sin acciones deniega el acceso.'));
    const rules=el('div'),ruleRows=[];const tableOptions=el('datalist');tableOptions.id='ua-table-options';for(const t of data.tables){const o=el('option');o.value=t;tableOptions.append(o);}form.append(tableOptions);
    function addRule(value={table:'',actions:[]}){const row=el('div',undefined,'ua-rule'),table=input(value.table);table.setAttribute('list',tableOptions.id);table.placeholder='Nombre físico de tabla';table.setAttribute('aria-label','Tabla de la regla');table.required=true;const choices=el('div',undefined,'ua-checks'),actions={};for(const a of data.actions){const c=input('','checkbox');c.checked=value.actions.includes(a);actions[a]=c;choices.append(field(labels[a]||a,c));}const r={row,table,actions};ruleRows.push(r);row.append(table,choices,button('Quitar regla',()=>{ruleRows.splice(ruleRows.indexOf(r),1);row.remove();dirty=true;}));rules.append(row);}
    for(const r of defaults.tableRules)addRule(r);form.append(rules,button('Añadir regla por tabla',()=>{addRule();dirty=true;}));
    role.onchange=()=>{const preset=data.roles.find(r=>r.role===role.value).permissions;for(const a of data.actions)actionInputs[a].checked=preset.actions.includes(a);raw.checked=preset.allowRawSql;dirty=true;};
    const hint=el('p',u?`Credenciales: ${u.hasPassword?'contraseña configurada':'sin contraseña web'} · token ${u.tokenPrefix}…`:'Al crear la identidad recibirás un token una sola vez.','ua-help');form.append(hint);
    const save=el('button','Guardar identidad','ua-primary');save.type='submit';form.append(save);
    form.onsubmit=e=>{e.preventDefault();if(!form.reportValidity())return;void run(async()=>{
      const split=v=>[...new Set(v.split(',').map(x=>x.trim()).filter(Boolean))];const permissions={actions:data.actions.filter(a=>actionInputs[a].checked),allowedBases:split(bases.value),allowedTables:split(tables.value),tableRules:ruleRows.map(r=>({table:r.table.value.trim(),actions:data.actions.filter(a=>r.actions[a].checked)})),allowRawSql:raw.checked};
      if(new Set(permissions.tableRules.map(r=>r.table)).size!==permissions.tableRules.length)throw new Error('No repitas una tabla en las reglas.');
      if(permissions.actions.includes('admin')&&!await confirm('Este permiso puede administrar accesos cuando el alcance es global. ¿Guardar esta configuración?'))return;
      const r=await call('agentbase_users_save',{...(u?{id:u.id,expectedRevision:u.revision}:{}),name:name.value,identityType:type.value,description:description.value,role:role.value,permissions,enabled:enabled.checked,expiresAt:expires.value?new Date(expires.value).toISOString():null,...(password.value?{password:password.value}:{})});
      password.value='';selected=r.structuredContent.user;dirty=false;await reload();selected=data.users.find(x=>x.id===selected.id);drawList();drawEditor();announce('Identidad guardada. Los permisos ya se aplican en MCP, API y web.');if(r._meta?.issuedToken)tokensDialog(r._meta.issuedToken);
    });};editor.append(form);
    if(u){const manage=el('div',undefined,'ua-manage');manage.append(el('h3','Acceso y credenciales'));
      const act=async(action)=>{if(dirty&&!await confirm('Hay cambios sin guardar. ¿Continuar con la acción sobre la versión guardada?'))return;const message={pause:'¿Pausar esta identidad y revocar sus sesiones?',resume:'¿Activar esta identidad con sus permisos actuales?',rotate_token:'¿Rotar el token? El anterior dejará de funcionar y las sesiones se revocarán.',trash:'¿Enviar esta identidad a la papelera? El acceso se revocará; se podrá restaurar deshabilitada.'};if(!await confirm(message[action]))return;await run(async()=>{const r=await call('agentbase_users_action',{id:u.id,expectedRevision:u.revision,action});dirty=false;await reload();selected=data.users.find(x=>x.id===u.id)||null;drawList();drawEditor();announce(action==='trash'?'Identidad enviada a la papelera.':'Acción completada.');if(r._meta?.issuedToken)tokensDialog(r._meta.issuedToken);});};
      if(u.id!==data.actorId)manage.append(button(u.enabled?'Pausar acceso':'Activar acceso',()=>act(u.enabled?'pause':'resume')),button('Rotar token',()=>act('rotate_token')),button('Enviar a papelera',()=>act('trash'),'ua-danger'));else manage.append(el('p','Tu propia identidad se protege frente a la revocación desde este panel.'));
      const table=select(Object.fromEntries(data.tables.map(t=>[t,t])),data.tables[0]||''),action=select(labels,'read'),check=el('p');table.setAttribute('aria-label','Tabla para comprobar acceso');action.setAttribute('aria-label','Acción para comprobar acceso');manage.append(el('h3','Comprobar acceso efectivo'),table,action,button('Comprobar permiso',()=>run(async()=>{const r=await call('agentbase_users_check_access',{user:u.id,table:table.value,action:action.value});check.textContent=r.structuredContent.allowed?'Permitido':'Denegado';check.setAttribute('role','status');})),check);editor.append(manage);
    }
  }
  drawList();drawEditor();
  return { dispose(){root.replaceChildren();} };
}
