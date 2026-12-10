export const visualLabels={table:'Tabla',cards:'Tarjetas',kanban:'Kanban',bar:'Gráfico de barras',donut:'Gráfico de anillo',calendar:'Calendario'};
export function drawVisualControls({data,el,button,change}){
 const form=el('form',undefined,'visual-controls');form.setAttribute('aria-label','Configurar vista');let config={...(data.visualization||{type:data.listPresentation?.layout.mode==='cards'?'cards':'table'})};
 function select(label,options,value){const wrap=el('label',label);const input=el('select');input.setAttribute('aria-label',label);for(const [key,text]of options){const option=el('option',text);option.value=key;input.append(option);}input.value=value??options[0]?.[0]??'';wrap.append(input);return {wrap,input};}
 const type=select('Tipo de vista',Object.entries(visualLabels),config.type);const fields=(data.queryControls?.fields||[]).filter(f=>!f.technical&&!f.hidden),options=el('div',undefined,'visual-options');form.append(type.wrap,options);
 function draw(){options.replaceChildren();const add=(label,names,key)=>{const s=select(label,names.map(f=>[f.name,f.label]),config[key]);options.append(s.wrap);config[key]=s.input.value;s.input.onchange=()=>{config[key]=s.input.value;};return s;};
  if(['kanban','bar','donut'].includes(config.type)){config.groupBy??=fields.find(f=>f.type==='single_select'||/^(estado|status)$/.test(f.name))?.name;add('Agrupar por',fields.filter(f=>!['json','multi_select','link'].includes(f.type)),'groupBy');}
  if(['bar','donut'].includes(config.type)){
   const metric=select('Métrica',[['count','Contar entradas'],['sum','Suma'],['avg','Promedio'],['min','Mínimo'],['max','Máximo']].filter(([key])=>config.type!=='donut'||['count','sum'].includes(key)),config.metric||'count');options.append(metric.wrap);config.metric=metric.input.value;metric.input.onchange=()=>{config.metric=metric.input.value;draw();};
   if(config.metric!=='count')add('Campo numérico',fields.filter(f=>['number','currency','percent','rating','rollup'].includes(f.type)),'valueField');
  }
  if(config.type==='calendar')add('Campo de fecha',fields.filter(f=>['date','datetime'].includes(f.type)),'dateField');
 }
 type.input.onchange=()=>{config={type:type.input.value};draw();};draw();
 const apply=button('Ver vista','button-secondary',()=>{});apply.type='submit';const error=el('p','','query-error');error.setAttribute('role','alert');error.hidden=true;form.append(apply,error);
 form.onsubmit=async event=>{event.preventDefault();error.hidden=true;const missing=config.type==='calendar'&&!config.dateField||['kanban','bar','donut'].includes(config.type)&&!config.groupBy||['bar','donut'].includes(config.type)&&config.metric!=='count'&&!config.valueField;
  if(missing){error.textContent='No hay un campo compatible. Elige otro tipo de vista o pide a Dot que añada el campo necesario.';error.hidden=false;return;}
  apply.disabled=true;try{await change(config);}finally{apply.disabled=false;}
 };return form;
}
const colors=['#699dfa','#42ba9b','#b793f3','#edb65e','#ed829b','#75c8d6','#8fba66','#ca9576'];
export function drawVisualBody({data,el,button,card,recordAction,change}){
 const visual=data.visualData;if(!visual)return null;const config=data.visualization,locale=data.listPresentation?.layout.locale||'es-MX',fmt=new Intl.NumberFormat(locale,{maximumFractionDigits:2});
 const section=el('section',undefined,'visual-view visual-'+visual.type);section.setAttribute('aria-label',visualLabels[visual.type]);
 if(visual.type==='kanban'){
  const board=el('div',undefined,'visual-kanban');
  for(const group of visual.groups){const lane=el('section',undefined,'visual-lane');const head=el('div',undefined,'visual-lane-head');head.append(el('h2',group.label),el('span',String(group.count),'count'));lane.append(head);for(const row of group.rows)lane.append(card(row));board.append(lane);}
  if(!visual.groups.length)board.append(el('p','No hay entradas que coincidan con los filtros.','empty-panel'));section.append(board);return section;
 }
 if(visual.type==='calendar'){
  const [year,month]=visual.month.split('-').map(Number);const monthDate=new Date(Date.UTC(year,month-1,1));
  const controls=el('div',undefined,'calendar-toolbar');const shift=step=>{const d=new Date(Date.UTC(year,month-1+step,1));return change({...config,month:d.toISOString().slice(0,7)});};
  controls.append(button('← Mes anterior','button-secondary',()=>shift(-1)),el('h2',new Intl.DateTimeFormat(locale,{month:'long',year:'numeric',timeZone:'UTC'}).format(monthDate)),button('Mes siguiente →','button-secondary',()=>shift(1)));section.append(controls,el('p',`${visual.shown} entradas este mes · ${visual.timeZone}`,'visual-caption'));
  const grid=el('div',undefined,'calendar-grid');for(const label of ['Lun','Mar','Mié','Jue','Vie','Sáb','Dom'])grid.append(el('div',label,'calendar-weekday'));
  const first=(monthDate.getUTCDay()+6)%7;const days=new Date(Date.UTC(year,month,0)).getUTCDate();for(let i=0;i<first;i++)grid.append(el('div',undefined,'calendar-day outside'));
  for(let day=1;day<=days;day++){const date=`${visual.month}-${String(day).padStart(2,'0')}`;const cell=el('section',undefined,'calendar-day');cell.setAttribute('aria-label',date);cell.append(el('span',String(day),'calendar-day-number'));
   for(const item of visual.items.filter(e=>e.date===date)){const row=item.row;const title=String(row[visual.titleField]??'Entrada '+row[data.recordKey||'id']);const action=recordAction(row,data);const node=action||el('span',title);node.textContent=(item.time?item.time+' · ':'')+title;node.classList.add('calendar-event');node.setAttribute('aria-label',`${date} ${item.time||''} ${title}`);cell.append(node);}grid.append(cell);}
  section.append(grid);if(visual.undated)section.append(el('p',`${visual.undated} entradas sin fecha válida.`,'visual-caption'));return section;
 }
 const heading=el('div',undefined,'chart-heading');heading.append(el('h2',visual.groupLabel),el('p',`${visual.total} entradas · ${visual.valueLabel} · ${({count:'Recuento',sum:'Suma',avg:'Promedio',min:'Mínimo',max:'Máximo'})[visual.metric]}`,'visual-caption'));section.append(heading);
 if(!visual.groups.length){section.append(el('p','No hay datos para representar.','empty-panel'));return section;}
 if(visual.type==='bar'){
  const values=visual.groups.map(g=>g.value??0),min=Math.min(0,...values),max=Math.max(0,...values),range=max-min||1;
  const chart=el('div',undefined,'bar-chart');chart.setAttribute('role','img');chart.setAttribute('aria-label',visual.groups.map(g=>`${g.label}: ${g.value==null?'sin valor':fmt.format(g.value)}`).join('; '));
  for(const [i,g]of visual.groups.entries()){const row=el('div',undefined,'bar-row');const track=el('div',undefined,'bar-track');const zero=el('span',undefined,'bar-zero');zero.style.left=(-min/range*100)+'%';const bar=el('span',undefined,'bar-fill');bar.style.left=((Math.min(g.value??0,0)-min)/range*100)+'%';bar.style.width=(Math.abs(g.value??0)/range*100)+'%';bar.style.background=colors[i%colors.length];track.append(zero,bar);row.append(el('span',g.label,'bar-label'),track,el('strong',g.value==null?'—':fmt.format(g.value),'bar-value'));chart.append(row);}section.append(chart);
 }else{
  const total=visual.groups.reduce((n,g)=>n+(g.value??0),0),layout=el('div',undefined,'donut-layout');
  if(total>0){let cursor=0;const stops=visual.groups.map((g,i)=>{const start=cursor;cursor+=(g.value??0)/total*100;return `${colors[i%colors.length]} ${start}% ${cursor}%`;});const ring=el('div',undefined,'donut-chart');ring.style.background=`conic-gradient(${stops.join(',')})`;ring.setAttribute('role','img');ring.setAttribute('aria-label',visual.groups.map(g=>`${g.label}: ${g.value==null?'sin valor':fmt.format(g.value)}`).join('; '));ring.append(el('div',fmt.format(total),'donut-center'));layout.append(ring);}else layout.append(el('p','No hay valores positivos para dibujar el anillo.'));
  const legend=el('ul',undefined,'chart-legend');for(const [i,g]of visual.groups.entries()){const line=el('li');const swatch=el('span',undefined,'chart-swatch');swatch.style.background=colors[i%colors.length];line.append(swatch,el('span',g.label),el('strong',g.value==null?'—':fmt.format(g.value)));legend.append(line);}layout.append(legend);section.append(layout);
 }
 return section;
}
