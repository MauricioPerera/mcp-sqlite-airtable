import {TABLE_ICONS,createTableIcon} from './table-icons.js';

/** Changes presentation only; existing list settings and record data stay intact. */
export function openTableSettings({table,icon='table',save,onSaved=()=>{}}) {
  const dialog=document.createElement('dialog');dialog.className='table-settings';dialog.setAttribute('aria-label','Configuración de tabla');
  const title=document.createElement('h2');title.textContent='Configuración de tabla';
  const name=document.createElement('p');name.className='table-settings-name';name.textContent=table;
  const form=document.createElement('form');
  const label=document.createElement('label');label.textContent='Icono de la tabla';
  const select=document.createElement('select');select.name='icon';
  for(const choice of TABLE_ICONS){const option=document.createElement('option');option.value=choice.id;option.textContent=choice.label;select.append(option);}
  select.value=TABLE_ICONS.some(choice=>choice.id===icon)?icon:'table';label.append(select);
  const preview=document.createElement('div');preview.className='table-settings-preview';preview.setAttribute('aria-hidden','true');
  const draw=()=>{preview.replaceChildren(createTableIcon(select.value));const caption=document.createElement('span');caption.textContent=TABLE_ICONS.find(choice=>choice.id===select.value).label;preview.append(caption);};select.onchange=draw;draw();
  const help=document.createElement('p');help.className='table-settings-help';help.textContent='El icono identifica esta tabla en la barra lateral y el explorador.';
  const status=document.createElement('p');status.className='table-settings-status';status.setAttribute('role','status');
  const actions=document.createElement('div');actions.className='table-settings-actions';
  const cancel=document.createElement('button');cancel.type='button';cancel.textContent='Cancelar';cancel.onclick=()=>dialog.close();
  const submit=document.createElement('button');submit.type='submit';submit.className='button-primary';submit.textContent='Guardar icono';actions.append(cancel,submit);
  let saving=false;dialog.oncancel=event=>{if(saving)event.preventDefault();};
  form.onsubmit=async event=>{event.preventDefault();if(saving)return;saving=true;select.disabled=cancel.disabled=submit.disabled=true;status.textContent='Guardando…';
    try{const value=select.value;await save(value);onSaved(value);dialog.close();}
    catch(error){status.setAttribute('role','alert');status.textContent=error.message||'No se pudo guardar el icono.';}
    finally{saving=false;select.disabled=cancel.disabled=submit.disabled=false;}
  };
  form.append(label,preview,help,status,actions);dialog.append(title,name,form);dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();select.focus();
}
