import {parseEntryValue,entryInputValue} from './form-values.js';
import {localCandidates} from './time-zone.js';
const labels={eq:'Es igual a',neq:'Es distinto de',contains:'Contiene',gt:'Mayor que',gte:'Mayor o igual que',lt:'Menor que',lte:'Menor o igual que',has:'Incluye',not_has:'No incluye',is_empty:'Está vacío',is_not_empty:'Tiene valor'};
export function drawListQueries({data,el,button,apply,reset,save,update}){
 const meta=data.queryControls,fields=new Map(meta.fields.map(f=>[f.name,f]));
 const form=el('form',undefined,'list-query-panel');form.noValidate=true;form.setAttribute('aria-label','Buscar, filtrar y ordenar');
 const searchRow=el('div',undefined,'query-search-row');let search;
 if(meta.searchFields.length){const group=el('div',undefined,'query-search');const label=el('label','Buscar en el listado');label.htmlFor='query-search';search=el('input');search.type='search';search.id=label.htmlFor;search.placeholder=meta.searchPlaceholder;search.maxLength=300;search.value=data.query?.search||'';group.append(label,search);searchRow.append(group);}
 const pageGroup=el('div',undefined,'query-page-size');const pageLabel=el('label','Por página');pageLabel.htmlFor='query-page-size';const size=el('select');size.id=pageLabel.htmlFor;
 for(const value of [...new Set([10,25,50,100,meta.pageSize,data.limit])].sort((a,b)=>a-b)){const option=el('option',String(value));option.value=String(value);size.append(option);}size.value=String(data.limit);pageGroup.append(pageLabel,size);searchRow.append(pageGroup);form.append(searchRow);
 const error=el('div',undefined,'query-error');error.setAttribute('role','alert');error.hidden=true;form.append(error);
 function rawValue(filter){const field=fields.get(filter.field);if(!field||filter.value==null)return '';return field.type==='checkbox'?String(filter.value):field.type==='datetime'?entryInputValue(field,filter.value,{timeZone:meta.timeZone}):String(filter.value);}
 let filterRows=(data.query?.filters||[]).map(f=>{const raw=rawValue(f);let occurrence='';if(fields.get(f.field)?.type==='datetime'&&raw){const candidates=localCandidates(raw,meta.timeZone);if(candidates.length>1)occurrence=candidates.indexOf(new Date(f.value).toISOString())===0?'earlier':'later';}return {...f,raw,occurrence};});let sortRows=(data.query?.sorts||[]).map(s=>({...s}));
 const filters=el('div',undefined,'query-filter-rows'),sorts=el('div',undefined,'query-sort-rows');
 function select(options,value,name){const node=el('select');node.setAttribute('aria-label',name);for(const [key,text] of options){const option=el('option',text);option.value=key;node.append(option);}node.value=value;return node;}
 function drawFilters(){filters.replaceChildren();filterRows.forEach((filter,index)=>{
  const field=fields.get(filter.field),row=el('div',undefined,'query-filter-row');const fieldSelect=select(meta.filterFields.map(name=>[name,fields.get(name).label]),filter.field,'Campo del filtro '+(index+1));
  const operator=select(field.operators.map(op=>[op,labels[op]]),filter.operator,'Operador del filtro '+(index+1));fieldSelect.onchange=()=>{filter.field=fieldSelect.value;filter.operator=fields.get(filter.field).operators[0];filter.raw='';filter.occurrence='';drawFilters();};operator.onchange=()=>{filter.operator=operator.value;drawFilters();};row.append(fieldSelect,operator);
  if(!['is_empty','is_not_empty'].includes(filter.operator)){
   let updateOccurrence=()=>{};let value;const choices=field.type==='checkbox'?[['','Seleccionar…'],['true','Sí'],['false','No']]:['single_select','multi_select'].includes(field.type)&&field.options.choices?.length?[['','Seleccionar…'],...field.options.choices.map(choice=>[choice,choice])]:null;
   if(choices){value=select(choices,filter.raw,'Valor del filtro '+(index+1));value.onchange=()=>{filter.raw=value.value;};}
   else {value=el('input');value.type=['number','currency','percent','rating'].includes(field.type)?'number':field.type==='date'?'date':field.type==='datetime'?'datetime-local':'text';value.step='any';value.value=filter.raw;value.placeholder=field.type==='link'?'ID relacionado':'Valor';value.setAttribute('aria-label','Valor del filtro '+(index+1));value.oninput=()=>{filter.raw=value.value;filter.occurrence='';if(field.type==='datetime')updateOccurrence();};}
   row.append(value);
   if(field.type==='datetime'){
    const occurrence=select([['','Elegir ocurrencia…'],['earlier','Primera ocurrencia'],['later','Segunda ocurrencia']],filter.occurrence,'Ocurrencia del filtro '+(index+1));occurrence.onchange=()=>{filter.occurrence=occurrence.value;};

    updateOccurrence=()=>{let candidates=[];try{if(value.value)candidates=localCandidates(value.value,meta.timeZone);}catch{}occurrence.hidden=candidates.length<2;};updateOccurrence();row.append(occurrence);
   }
  }
  row.append(button('×','query-remove',()=>{filterRows.splice(index,1);drawFilters();}));row.lastChild.setAttribute('aria-label','Quitar filtro '+(index+1));filters.append(row);
 });}
 function drawSorts(){sorts.replaceChildren();sortRows.forEach((sort,index)=>{
  const field=fields.get(sort.field),row=el('div',undefined,'query-sort-row');const column=select(meta.sortFields.map(name=>[name,fields.get(name).label]),sort.field,'Campo del orden '+(index+1));
  const dated=['date','datetime'].includes(field.type),number=['number','currency','percent','rating'].includes(field.type);const direction=select([['asc',dated?'Más antiguos primero':number?'Menor a mayor':'A → Z'],['desc',dated?'Más recientes primero':number?'Mayor a menor':'Z → A']],sort.direction,'Dirección del orden '+(index+1));column.onchange=()=>{sort.field=column.value;drawSorts();};direction.onchange=()=>{sort.direction=direction.value;};
  row.append(column,direction,button('×','query-remove',()=>{sortRows.splice(index,1);drawSorts();}));row.lastChild.setAttribute('aria-label','Quitar orden '+(index+1));sorts.append(row);
 });}
 const builders=el('div',undefined,'query-builders');
 if(meta.filterFields.length){const block=el('section',undefined,'query-builder');const head=el('div',undefined,'query-builder-heading');head.append(el('strong','Filtros'),button('+ Añadir filtro','query-add',()=>{if(filterRows.length>=meta.maxFilters)return;const name=meta.filterFields[0];filterRows.push({field:name,operator:fields.get(name).operators[0],raw:'',occurrence:''});drawFilters();}));block.append(head,filters);builders.append(block);}
 if(meta.sortFields.length){const block=el('section',undefined,'query-builder');const head=el('div',undefined,'query-builder-heading');head.append(el('strong','Ordenar'),button('+ Añadir orden','query-add',()=>{if(sortRows.length>=meta.maxSorts)return;sortRows.push({field:meta.sortFields[0],direction:'asc'});drawSorts();}));block.append(head,sorts);builders.append(block);}form.append(builders);drawFilters();drawSorts();
 const foot=el('div',undefined,'query-panel-footer');const info=el('p',`${data.total} resultados de ${data.baseTotal} entradas`+(meta.baseViewConstrained?' · Se conservan los filtros de la vista.':'')+(meta.fields.some(f=>f.type==='datetime')?' · Horas en '+meta.timeZone+'.':''),'query-results');info.setAttribute('role','status');const actions=el('div',undefined,'pager');const submit=button('Aplicar','query-apply',()=>{});submit.type='submit';const resetButton=button('Restablecer','button-secondary',()=>reset());actions.append(resetButton,submit);foot.append(info,actions);form.append(foot);
 let intent=null,nameBox,nameInput,confirm,saveAs,updateButton;const requestId=crypto.randomUUID();
 if(data.savedViewsCanSave){
  nameBox=el('section',undefined,'saved-view-name');nameBox.hidden=true;nameBox.append(el('strong','Guardar una vista nueva'),el('p','Se guardarán la búsqueda, los filtros y el orden de estos controles.','query-results'));
  const row=el('div',undefined,'saved-view-name-row');const label=el('label','Nombre de la vista');label.htmlFor='saved-view-name';nameInput=el('input');nameInput.id=label.htmlFor;nameInput.maxLength=100;nameInput.placeholder='Ejemplo: Inmuebles disponibles';
  const group=el('div');group.append(label,nameInput);confirm=button('Guardar vista','query-apply',()=>{});confirm.type='submit';const cancel=button('Cancelar','button-secondary',()=>{nameBox.hidden=true;});row.append(group,confirm,cancel);nameBox.append(row);form.append(nameBox);
  nameInput.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();confirm.click();}};
  saveAs=button('Guardar como vista','button-secondary',()=>{nameBox.hidden=false;nameInput.focus();});actions.insertBefore(saveAs,resetButton);
  if(data.savedView){updateButton=button('Guardar cambios en esta vista','button-secondary',()=>{intent='update';form.requestSubmit(submit);});actions.insertBefore(updateButton,resetButton);}
 }
 let pending=false;form.onsubmit=async event=>{
  event.preventDefault();if(pending)return;error.hidden=true;
  const mode=event.submitter===confirm?'save':intent||'apply';intent=null;
  try{
   if(mode==='save'&&!nameInput.value.trim())throw new Error('Escribe el nombre de la vista.');
   const converted=filterRows.map(filter=>{
    if(['is_empty','is_not_empty'].includes(filter.operator))return {field:filter.field,operator:filter.operator};const field=fields.get(filter.field);if(filter.raw==='')throw new Error('Completa el filtro de '+field.label+'.');
    const value=field.type==='checkbox'?filter.raw==='true':field.type==='datetime'?parseEntryValue(field,{local:filter.raw,disambiguation:filter.occurrence},{timeZone:meta.timeZone}):['number','currency','percent','rating','date'].includes(field.type)?parseEntryValue(field,filter.raw):filter.raw;
    return {field:filter.field,operator:filter.operator,value};
   });pending=true;for(const node of [submit,resetButton,saveAs,updateButton,confirm])if(node)node.disabled=true;submit.textContent='Procesando…';const query={search:search?.value||'',filters:converted,sorts:sortRows},limit=Number(size.value);
   if(mode==='save')await save(query,limit,nameInput.value.trim(),requestId);else if(mode==='update')await update(query,limit);else await apply(query,limit);
  }catch(e){error.textContent=e.message;error.hidden=false;}finally{pending=false;for(const node of [submit,resetButton,saveAs,updateButton,confirm])if(node)node.disabled=false;submit.textContent='Aplicar';}
 };return form;
}
