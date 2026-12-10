export function drawSavedNavigation({data,el,button,request}){
 let navigation=data.savedNavigation,current=navigation.menus[0],working=false;
 const details=el('details',undefined,'saved-navigation');const summary=el('summary','Acceso en barra lateral');const status=el('span','','navigation-status');summary.append(status);details.append(summary);
 const form=el('form',undefined,'saved-navigation-form');form.noValidate=true;
 const row=el('div',undefined,'navigation-controls');const titleGroup=el('div');const label=el('label','Nombre del acceso');label.htmlFor='navigation-title';const title=el('input');title.id=label.htmlFor;title.maxLength=80;title.value=current?.title||navigation.defaultTitle;titleGroup.append(label,title);
 const iconGroup=el('div');const iconLabel=el('label','Icono del acceso');iconLabel.htmlFor='navigation-icon';const icon=el('select');icon.id=iconLabel.htmlFor;for(const [key,name] of Object.entries(navigation.icons)){const option=el('option',name);option.value=key;icon.append(option);}icon.value=current?.icon||'bookmark';iconGroup.append(iconLabel,icon);row.append(titleGroup,iconGroup);form.append(row);
 const actions=el('div',undefined,'pager');const save=button('Publicar acceso','query-apply',()=>{});save.type='submit';const toggle=button('Desactivar acceso','button-secondary',()=>run({enabled:!current.enabled}));actions.append(save,toggle);form.append(actions);
 const note=el('p','Los accesos, nombres e iconos se actualizan en la barra interna de AgentBase por eventos.','navigation-help');form.append(note);
 const feedback=el('p','','navigation-feedback');feedback.setAttribute('role','status');feedback.hidden=true;form.append(feedback);details.append(form);
 function refresh(){current=navigation.menus[0];status.textContent=current?(current.enabled?'Publicado':'Desactivado'):'Sin publicar';save.textContent=current?'Guardar acceso':'Publicar acceso';toggle.hidden=!current;toggle.textContent=current?.enabled?'Desactivar acceso':'Volver a publicar';}
 async function run(patch){if(working)return;working=true;save.disabled=true;toggle.disabled=true;feedback.hidden=true;
  try{const response=await request({savedViewId:data.savedViewId,slug:navigation.defaultSlug,...patch});navigation=response.navigation;refresh();title.value=current.title;icon.value=current.icon;feedback.textContent=current.enabled?'Acceso publicado en la barra interna.':'Acceso desactivado. La vista y sus datos se conservan.';feedback.setAttribute('role','status');feedback.hidden=false;}
  catch(error){feedback.textContent=error.message||'No se pudo guardar el acceso.';feedback.setAttribute('role','alert');feedback.hidden=false;}
  finally{working=false;save.disabled=false;toggle.disabled=false;}
 }
 form.onsubmit=event=>{event.preventDefault();if(!title.value.trim()){feedback.textContent='Escribe el nombre del acceso.';feedback.setAttribute('role','alert');feedback.hidden=false;title.focus();return;}void run({title:title.value.trim(),icon:icon.value,enabled:current?.enabled??true});};refresh();return details;
}
