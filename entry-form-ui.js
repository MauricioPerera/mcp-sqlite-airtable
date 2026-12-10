import {DEFAULT_TIME_ZONE,localCandidates} from './time-zone.js';
import {parseEntryValue,entryInputValue} from './form-values.js';
export function drawEntryForm({config,root,el,button,submit,cancel,customize}){
 const layout=config.layout||{};root.replaceChildren();root.classList.remove('typed-list','record-profile');root.classList.add('entry-form');root.dataset.accent=layout.accent||'teal';root.dataset.density=layout.density||'comfortable';
 const top=el('div',undefined,'profile-topbar');top.append(button('← Cancelar','profile-back',cancel),el('span',config.collectionTitle,'profile-breadcrumb'),button('Pedir un cambio','button-secondary',customize));root.append(top);
 const form=el('form',undefined,'entry-form-card');form.noValidate=true;
 const intro=el('header',undefined,'entry-form-intro');intro.append(el('div',config.mode==='create'?'NUEVA ENTRADA':'EDITAR ENTRADA','eyebrow'),el('h1',config.mode==='create'?layout.createTitle||'Crear entrada':layout.editTitle||'Editar entrada'));
 intro.append(el('p',layout.description||'Completa los campos y guarda cuando esté listo. Los campos con * son obligatorios.','intro-copy'));form.append(intro);
 const summary=el('div',undefined,'entry-errors');summary.setAttribute('role','alert');summary.tabIndex=-1;summary.hidden=true;form.append(summary);
 const fields=new Map(config.fields.map(f=>[f.name,f])),controls=new Map(),initial=new Map(),errors=new Map(),consumed=new Set();
 const grid=el('div',undefined,'entry-sections');grid.dataset.columns=String(layout.columns||2);
 function group(title,names){
  const selected=names.map(n=>fields.get(n)).filter(f=>f&&!consumed.has(f.name));if(!selected.length)return;
  const section=el('section',undefined,'entry-section');if(title)section.append(el('h2',title));const body=el('div',undefined,'entry-fields');
  for(const field of selected){consumed.add(field.name);const value=entryInputValue(field,config.values[field.name],layout);const wrap=el('div',undefined,'entry-field'+(field.fullWidth||['long_text','json'].includes(field.type)?' full-width':''));const id='entry-field-'+field.name;
   const label=el('label',field.label+(field.required?' *':''));label.htmlFor=id;wrap.append(label);let control,read;
   if(field.type==='checkbox'){control=el('input');control.type='checkbox';control.checked=value===true;read=()=>control.checked;wrap.classList.add('entry-checkbox');}
   else if(field.type==='rating'||['single_select','multi_select'].includes(field.type)&&field.options.choices?.length||field.type==='link'&&field.choices){
    control=el('select');control.multiple=field.type==='multi_select'||field.type==='link'&&Boolean(field.options.multiple);if(!control.multiple){const option=el('option','Seleccionar…');option.value='';control.append(option);}
    const options=field.type==='rating'?Array.from({length:field.options.max||5},(_,i)=>({value:String(i+1),label:'★'.repeat(i+1)+' · '+(i+1)})):field.type==='link'?field.choices:field.options.choices.map(v=>({value:v,label:v}));
    for(const option of options){const node=el('option',option.label);node.value=option.value;node.selected=Array.isArray(value)?value.includes(option.value):value===option.value;control.append(node);}if(control.multiple)control.size=Math.min(5,Math.max(3,options.length));else control.value=value;
    read=()=>control.multiple?[...control.selectedOptions].map(o=>o.value):control.value;
   }else{
    control=el(['long_text','json'].includes(field.type)?'textarea':'input');if(control.tagName==='INPUT'){control.type=({number:'number',currency:'number',percent:'number',email:'email',url:'url',phone:'tel',date:'date',datetime:'datetime-local'})[field.type]||'text';if(['number','currency','percent','datetime'].includes(field.type))control.step='any';}
    if(control.tagName==='TEXTAREA')control.rows=field.type==='json'?5:4;control.value=Array.isArray(value)?value.join(', '):value;control.placeholder=field.placeholder||'';read=()=>control.value;
   }
   const originalLocal=control.value;
   let repeated,occurrence;
   function syncOccurrence(){
    if(!occurrence)return;let candidates=[];try{if(control.value)candidates=localCandidates(control.value,layout.timeZone||DEFAULT_TIME_ZONE);}catch{}
    repeated.hidden=candidates.length<2;occurrence.value='';
    if(candidates.length>1&&control.value===originalLocal){const original=new Date(config.values[field.name]).toISOString();occurrence.value=candidates.indexOf(original)===0?'earlier':'later';}
   }
   if(field.type==='datetime'){
    repeated=el('div',undefined,'entry-repeated');const caption=el('label','Esta hora ocurre dos veces');caption.htmlFor=id+'-occurrence';occurrence=el('select');occurrence.id=caption.htmlFor;occurrence.setAttribute('aria-label','Ocurrencia de '+field.label);
    for(const [key,text] of [['','Selecciona la ocurrencia…'],['earlier','Primera ocurrencia'],['later','Segunda ocurrencia']]){const option=el('option',text);option.value=key;occurrence.append(option);}repeated.append(caption,occurrence);read=()=>({local:control.value,disambiguation:occurrence.value});syncOccurrence();
   }
   control.id=id;control.name=field.name;control.setAttribute('aria-required',String(field.required));if(field.type!=='checkbox')control.required=field.required;
   const help=field.help||field.description||(field.type==='datetime'?`Fecha y hora en ${layout.timeZone||DEFAULT_TIME_ZONE}.`:field.type==='percent'?'Valor en puntos porcentuales (ej. 25 para 25 %).':field.type==='json'?'Objeto, lista o valor en JSON válido.':field.type==='multi_select'?'Selecciona una o varias opciones.':field.type==='link'&&!field.choices?'Identificadores relacionados'+(field.options.multiple?', separados por comas.':'.'):'');
   if(field.type==='checkbox'){const line=el('div',undefined,'entry-check-control');line.append(control,el('span','Activado'));wrap.append(line);}else wrap.append(control);
   if(repeated)wrap.append(repeated);
   if(help){const hint=el('p',help,'entry-help');hint.id=id+'-help';wrap.append(hint);control.setAttribute('aria-describedby',hint.id);}
   if(field.type==='datetime'&&(field.help||field.description))wrap.append(el('p',`Fecha y hora en ${layout.timeZone||DEFAULT_TIME_ZONE}.`,'entry-help'));
   const error=el('p','','entry-field-error');error.id=id+'-error';error.hidden=true;wrap.append(error);errors.set(field.name,error);controls.set(field.name,{field,control,read});initial.set(field.name,JSON.stringify(read()));
   control.oninput=()=>{syncOccurrence();error.hidden=true;control.removeAttribute('aria-invalid');};body.append(wrap);
  }section.append(body);grid.append(section);
 }
 for(const section of layout.sections||[])group(section.title,section.fields);
 group(layout.sections?.length?'Otros campos':'',[...new Set([...(layout.order||[]),...config.fields.map(f=>f.name)])]);form.append(grid);
 const footer=el('div',undefined,'entry-form-actions');const save=button(layout.submitLabel||(config.mode==='create'?'Crear entrada':'Guardar cambios'),'entry-submit',()=>{});save.type='submit';const cancelButton=button('Cancelar','button-secondary',cancel);footer.append(save,cancelButton);form.append(footer);root.append(form);
 function showErrors(messages){summary.replaceChildren();summary.hidden=false;summary.append(el('strong','No se guardó la entrada. Revisa lo siguiente:'));const list=el('ul');for(const [name,message] of Object.entries(messages)){list.append(el('li',(fields.get(name)?.label?fields.get(name).label+': ':'')+message));const error=errors.get(name),item=controls.get(name);if(error&&item){error.textContent=message;error.hidden=false;item.control.setAttribute('aria-invalid','true');item.control.setAttribute('aria-describedby',[item.control.id+'-help',error.id].join(' '));}}summary.append(list);summary.focus();}
 let saving=false;form.onsubmit=async event=>{
  event.preventDefault();if(saving)return;summary.hidden=true;const values={},messages={};
  for(const [name,{field,control,read}] of controls){const raw=read();if(!control.checkValidity()){messages[name]=control.validity.valueMissing?'Completa este campo obligatorio.':'Revisa el formato de este campo.';continue;}try{const value=parseEntryValue(field,raw,layout);if(field.required&&(value===null||typeof value==='string'&&!value.trim()||Array.isArray(value)&&!value.length)){messages[name]='Completa este campo obligatorio.';continue;}if(config.mode==='create'||JSON.stringify(raw)!==initial.get(name))values[name]=value;}catch(error){messages[name]=error.message;}}
  if(Object.keys(messages).length){showErrors(messages);return;}saving=true;save.disabled=true;cancelButton.disabled=true;save.textContent='Guardando…';
  try{const response=await submit(values);if(response.validationErrors)showErrors(response.validationErrors);}catch(error){showErrors({_form:error.message||'No se pudo conectar. Tu borrador se conserva.'});}finally{saving=false;save.disabled=false;cancelButton.disabled=false;save.textContent=layout.submitLabel||(config.mode==='create'?'Crear entrada':'Guardar cambios');}
 };
}
