/** The picker keeps IDs across pages; the server remains authoritative at restore time. */
export function createTrashUI({root,el,button,header,request,loadTables,openForm,onBusy=()=>{}}){
  let page=null,active=false,working=false;
  let restoreButton,countLabel,pageCheckbox,clearButton,rowCheckboxes=[];
  const rowKey=data=>data.rowIdKey??(data.idColumn==='rowid'?'__recovery_rowid__':data.idColumn);
  const key=value=>JSON.stringify(value);
  const text=value=>value==null?'—':typeof value==='object'?JSON.stringify(value):String(value);

  function prepare(){
    root.replaceChildren();root.classList.remove('typed-list','record-profile','entry-form');root.classList.add('trash-selection');
  }
  function error(message){
    root.querySelector('.trash-error')?.remove();
    const warning=el('p',String(message),'error trash-error');warning.setAttribute('role','alert');root.append(warning);
  }
  async function run(action){
    if(working)return;
    working=true;onBusy(true);root.setAttribute('aria-busy','true');root.querySelector('.trash-error')?.remove();
    const locked=[...root.querySelectorAll('button,input,select')].map(node=>[node,node.disabled]);
    for(const [node] of locked)node.disabled=true;
    try{await action();}catch(e){if(active)error(e.message||e);}
    finally{
      working=false;onBusy(false);root.removeAttribute('aria-busy');
      for(const [node,disabled] of locked)if(node.isConnected)node.disabled=disabled;
      if(active&&page)updateSelection();
    }
  }
  async function list(){const data=await request('trash_list',{});if(active)renderList(data);}
  function openRecords(item,table){
    return run(async()=>{
      const data=await request('trash_list_records',{id:item.id,table:table.table,idColumn:table.idColumn,limit:25,offset:0,preview:true});
      if(active)renderRecords(data);
    });
  }
  function renderList(data){
    active=true;page=null;prepare();
    header('Papelera','Recupera objetos completos o elige los registros de un borrado masivo. Los pendientes se conservan.','PAPELERA');
    const actions=el('div',undefined,'pager trash-actions');
    actions.append(button('Actualizar papelera','button-secondary',()=>run(list)));
    if(data.trash.length)actions.append(button('Elegir con formulario','button-secondary',openForm));root.append(actions);
    const kinds={record:'Registros',field:'Campo',table:'Tabla',base:'Base',view:'Vista',comment:'Comentario',automation:'Automatización',page:'Página',user:'Usuario',subscription:'Suscripción'};
    if(!data.trash.length)root.append(el('p','La papelera está vacía.','empty-panel'));
    for(const item of data.trash){
      const card=el('section',undefined,'list-card trash-item');card.dataset.trashId=item.id;
      card.append(el('h2',item.label),el('p',`${kinds[item.kind]||item.kind} · ${new Date(item.deletedAt).toLocaleString()}`,'page-count'));
      if(item.kind==='user')card.append(el('p','El usuario volverá deshabilitado, con sus tokens revocados.','page-count'));
      const controls=el('div',undefined,'pager trash-actions');
      for(const table of item.recordTables||[]){
        const choose=button((item.recordTables.length>1?`Elegir registros de ${table.label}`:'Elegir registros')+` (${table.total})`,'button-secondary trash-choose',()=>openRecords(item,table));
        controls.append(choose);
      }
      controls.append(button('Restaurar todo','button-secondary',()=>run(async()=>{
        const result=await request('trash_restore',{id:item.id});
        if(!result.restored)throw new Error('La entrada ya no está disponible. Actualiza la papelera.');
        if(active)await list();
      })));
      card.append(controls);root.append(card);
    }
  }
  function updateSelection(){
    if(!page||!restoreButton)return;
    const count=page.selected.size;
    countLabel.textContent=`${count} ${count===1?'registro seleccionado':'registros seleccionados'}`;
    restoreButton.textContent=`Restaurar seleccionados (${count})`;restoreButton.disabled=working||!count;
    clearButton.disabled=working||!count;
    let checked=0;
    for(const {input,id} of rowCheckboxes){input.checked=page.selected.has(key(id));if(input.checked)checked++;input.disabled=working||(!input.checked&&count>=1000);}
    pageCheckbox.checked=!!rowCheckboxes.length&&checked===rowCheckboxes.length;
    pageCheckbox.indeterminate=checked>0&&checked<rowCheckboxes.length;
    pageCheckbox.disabled=working||!rowCheckboxes.length;
  }
  function select(id,checked){
    if(working)return;
    if(checked&&page.selected.size>=1000&&!page.selected.has(key(id))){error('Puedes recuperar hasta 1000 registros por selección. Restaura esta selección antes de continuar.');updateSelection();return;}
    if(checked)page.selected.set(key(id),id);else page.selected.delete(key(id));updateSelection();
  }
  async function fetchPage(offset){
    const current=page;
    const data=await request('trash_list_records',{id:current.data.id,table:current.data.table,idColumn:current.data.idColumn,offset,limit:current.data.limit,preview:true});
    if(active&&page===current)renderRecords(data);
  }
  function renderRecords(data){
    active=true;
    if(!page||page.data.id!==data.id||page.data.table!==data.table)page={data,selected:new Map(),message:''};else page.data=data;
    prepare();header('Elegir registros',data.tableLabel||data.table,'PAPELERA');
    const back=button('← Volver a la papelera','button-secondary',()=>run(list));root.append(back);
    root.append(el('p','Marca los registros que quieres recuperar. La selección se conserva al cambiar de página; los demás seguirán en la papelera.','intro-copy trash-hint'));
    if(page.message){const notice=el('p',page.message,'trash-success');notice.setAttribute('role','status');root.append(notice);}
    const bar=el('div',undefined,'trash-selection-bar');
    countLabel=el('span',undefined,'trash-selected-count');countLabel.setAttribute('aria-live','polite');
    restoreButton=button('Restaurar seleccionados (0)','button-primary',()=>run(async()=>{
      const current=page,ids=[...current.selected.values()];if(!ids.length)return;
      const result=await request('trash_restore_records',{id:current.data.id,table:current.data.table,idColumn:current.data.idColumn,rowIds:ids});
      if(!result.restored)throw new Error('No se pudo restaurar la selección. Actualiza la papelera.');
      // Consume the UI selection only after the transaction has committed successfully.
      current.selected.clear();
      current.message=`Se ${result.restoredCount===1?'restauró 1 registro':`restauraron ${result.restoredCount} registros`}. Quedan ${result.remainingRowCount} en la papelera de esta tabla.`;
      if(!active||page!==current)return;
      if(result.remainingRowCount){
        const offset=Math.min(current.data.offset,Math.max(0,Math.floor((result.remainingRowCount-1)/current.data.limit)*current.data.limit));
        // Paint success before refreshing, so a refresh failure cannot cause an accidental retry.
        renderRecords({...current.data,rows:[],total:result.remainingRowCount,offset});
        await fetchPage(offset);
      }else renderRecords({...current.data,rows:[],total:0,offset:0});
    }));
    clearButton=button('Limpiar selección','button-secondary',()=>{page.selected.clear();updateSelection();});
    bar.append(countLabel,clearButton,restoreButton);root.append(bar);
    const wrap=el('div',undefined,'table-wrap trash-records');const table=el('table');table.setAttribute('aria-label','Registros pendientes de restaurar');
    const idKey=rowKey(data),columns=[idKey,...new Set(data.rows.flatMap(row=>Object.keys(row)).filter(name=>name!==idKey&&name!=='__recovery_rowid__'))];
    const head=el('thead'),headRow=el('tr'),selectHead=el('th');selectHead.scope='col';
    pageCheckbox=el('input');pageCheckbox.type='checkbox';pageCheckbox.setAttribute('aria-label','Seleccionar página actual');
    pageCheckbox.onchange=()=>{
      const checked=pageCheckbox.checked;
      const added=rowCheckboxes.filter(row=>!page.selected.has(key(row.id))).length;
      if(checked&&page.selected.size+added>1000){error('Esta página supera el máximo de 1000 seleccionados. Recupera tu selección antes de continuar.');updateSelection();return;}
      for(const row of rowCheckboxes)select(row.id,checked);
    };
    selectHead.append(pageCheckbox);headRow.append(selectHead);
    for(const column of columns){const th=el('th',column===idKey?'ID':column);th.scope='col';headRow.append(th);}head.append(headRow);table.append(head);
    const body=el('tbody');rowCheckboxes=[];
    for(const row of data.rows){
      const id=row[idKey],tr=el('tr'),cell=el('td'),input=el('input');input.type='checkbox';input.setAttribute('aria-label',`Seleccionar registro ${id}`);
      input.onchange=()=>select(id,input.checked);cell.append(input);tr.append(cell);rowCheckboxes.push({input,id});
      for(const column of columns){const td=el('td',text(row[column]));tr.append(td);}body.append(tr);
    }
    table.append(body);wrap.append(table);root.append(wrap);
    if(!data.total)root.append(el('p','No quedan registros pendientes de esta tabla en la entrada.','empty-panel'));
    root.append(el('p','Vista previa: los textos largos y los datos binarios se resumen. La restauración recupera el contenido original completo.','page-count trash-hint'));
    const footer=el('footer',undefined,'footer'),from=data.rows.length?data.offset+1:0;
    footer.append(el('span',`${from}–${data.offset+data.rows.length} de ${data.total} pendientes`,'page-count'));
    const controls=el('div',undefined,'pager'),prev=button('← Anterior','button-secondary',()=>run(()=>fetchPage(Math.max(0,data.offset-data.limit)))),next=button('Siguiente →','button-secondary',()=>run(()=>fetchPage(data.offset+data.limit)));
    prev.disabled=!data.offset;next.disabled=data.offset+data.limit>=data.total;controls.append(prev,next);footer.append(controls);root.append(footer);updateSelection();
  }
  return {renderList,renderRecords,leave(){active=false;page=null;root.classList.remove('trash-selection');}};
}
