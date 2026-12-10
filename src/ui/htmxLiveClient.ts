/** First-party external script: no inline handlers or unsafe-inline CSP exception. */
export const htmxLiveClient=String.raw`(()=>{
 const baselines=new WeakMap(),submitted=new WeakMap();let pending=false;
 const forms=()=>[...document.querySelectorAll('#ui-region form')];
 const value=form=>JSON.stringify([...form.elements].filter(e=>e.name&&!e.disabled&&e.type!=='hidden').map(e=>[e.name,e.multiple?[...e.selectedOptions].map(option=>option.value):e.type==='checkbox'||e.type==='radio'?e.checked:e.value]));
 const dirty=()=>forms().some(form=>baselines.has(form)&&baselines.get(form)!==value(form));
 const capture=()=>forms().forEach(form=>{if(!baselines.has(form))baselines.set(form,value(form));});
 const notice=()=>{let box=document.getElementById('ui-live-pending');if(!box){box=document.createElement('div');box.id='ui-live-pending';box.setAttribute('role','status');document.getElementById('ui-region')?.before(box);}box.textContent='Hay cambios nuevos. Guarda o descarta tu borrador para actualizar. ';const discard=document.createElement('button');discard.type='button';discard.textContent='Descartar borrador y actualizar';discard.onclick=()=>{if(!window.confirm('¿Descartar los cambios sin guardar?'))return;forms().forEach(form=>baselines.set(form,value(form)));pending=false;box.remove();refresh();};box.append(discard);};
 const refresh=()=>{const region=document.getElementById('ui-region');if(region&&window.htmx)window.htmx.ajax('GET',region.getAttribute('hx-get'),{target:region,swap:'outerHTML',values:{q:document.getElementById('ui-search-input')?.value??''}});};
 document.addEventListener('input',capture,true);document.addEventListener('change',capture,true);
 document.addEventListener('htmx:beforeRequest',event=>{const form=event.detail.elt?.closest('form');if(form)submitted.set(form,value(form));});
 document.addEventListener('htmx:beforeSwap',event=>{
  if(event.detail.target?.id!=='ui-region')return;
  const source=event.detail.requestConfig?.elt??event.detail.elt;
  const form=source?.closest?.('form');
  const saved=form&&event.detail.xhr?.status>=200&&event.detail.xhr.status<300&&submitted.get(form)===value(form);
  if(saved)baselines.set(form,value(form));
  if(dirty()){event.detail.shouldSwap=false;pending=true;notice();}
  else if(saved){pending=false;document.getElementById('ui-live-pending')?.remove();}
 });
 document.addEventListener('htmx:afterSwap',()=>{capture();if(pending&&!dirty()){pending=false;document.getElementById('ui-live-pending')?.remove();refresh();}});
 new MutationObserver(capture).observe(document.documentElement,{childList:true,subtree:true});capture();
})();`;
