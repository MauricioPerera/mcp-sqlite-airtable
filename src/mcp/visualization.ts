import * as z from 'zod/v4';

export const Visualization=z.object({
 type:z.enum(['table','cards','kanban','bar','donut','calendar']),
 groupBy:z.string().min(1).optional(),metric:z.enum(['count','sum','avg','min','max']).optional(),
 valueField:z.string().min(1).optional(),dateField:z.string().min(1).optional(),titleField:z.string().min(1).optional(),
 month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
}).strict();
export type VisualConfig=z.infer<typeof Visualization>;
type Field={name:string;type:string;label:string;technical?:boolean;hidden?:boolean};
const numeric=['number','currency','percent','rating','rollup'];
export function resolveVisualization(input:VisualConfig,fields:Field[],timeZone:string):VisualConfig{
 const v=Visualization.parse(input),visible=fields.filter(f=>!f.hidden&&!f.technical),byName=new Map(visible.map(f=>[f.name,f]));
 for(const name of [v.groupBy,v.valueField,v.dateField,v.titleField])if(name&&!byName.has(name))throw new Error('La visualización usa un campo oculto o no disponible en esta vista.');
 if(['kanban','bar','donut'].includes(v.type)){
  v.groupBy??=visible.find(f=>f.type==='single_select'||/^(estado|status)$/.test(f.name))?.name??visible.find(f=>f.type==='text')?.name;
  if(!v.groupBy||['json','multi_select','link'].includes(byName.get(v.groupBy)!.type))throw new Error('Selecciona un campo escalar para agrupar.');
 }
 if(v.type==='bar'||v.type==='donut'){
  if(v.type==='donut'&&v.metric&&!['count','sum'].includes(v.metric))throw new Error('El anillo admite recuento o suma. Usa barras para promedios, mínimos y máximos.');
  v.metric??='count';if(v.metric!=='count'){
   v.valueField??=visible.find(f=>numeric.includes(f.type))?.name;
   if(!v.valueField||!numeric.includes(byName.get(v.valueField)!.type))throw new Error('Esta métrica necesita un campo numérico.');
  }
 }
 v.titleField??=visible.find(f=>f.type==='text')?.name;
 if(v.type==='calendar'){
  v.dateField??=visible.find(f=>f.type==='date'||f.type==='datetime')?.name;
  if(!v.dateField||!['date','datetime'].includes(byName.get(v.dateField)!.type))throw new Error('El calendario necesita un campo de fecha o fecha y hora.');
  if(!v.month){const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit'}).formatToParts(new Date()).map(p=>[p.type,p.value]));v.month=`${p.year}-${p.month}`;}
 }
 return v;
}
function calendarDate(value:unknown,type:string,timeZone:string){
 if(value==null||value==='')return null;
 if(type==='date'){const s=String(value),d=new Date(s+'T00:00:00Z');return /^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===s?{date:s}:null;}
 const d=new Date(String(value));if(!Number.isFinite(d.getTime()))return null;
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(d).map(p=>[p.type,p.value]));
 return {date:`${p.year}-${p.month}-${p.day}`,time:`${p.hour}:${p.minute}`};
}
export function buildVisualization(rows:Record<string,unknown>[],config:VisualConfig,fields:Field[],timeZone:string){
 const byName=new Map(fields.map(f=>[f.name,f]));
 if(config.type==='calendar'){
  const items:Array<{date:string;time?:string;row:Record<string,unknown>}>=[];let undated=0;
  for(const row of rows){const date=calendarDate(row[config.dateField!],byName.get(config.dateField!)!.type,timeZone);if(!date){undated++;continue;}if(date.date.startsWith(config.month!))items.push({...date,row});}
  if(items.length>500)throw new Error('El mes supera 500 entradas. Reduce los filtros para mostrar el calendario completo.');
  return {type:config.type,month:config.month,items,undated,total:rows.length,shown:items.length,timeZone,titleField:config.titleField};
 }
 if(config.type==='table'||config.type==='cards')return undefined;
 const groups=new Map<string,{label:string;count:number;values:number[];rows:Record<string,unknown>[]} >();
 for(const row of rows){let raw=row[config.groupBy!];const f=byName.get(config.groupBy!);if(raw!=null&&f&&['date','datetime'].includes(f.type))raw=calendarDate(raw,f.type,timeZone)?.date??null;
  const label=raw==null||raw===''?'Sin asignar':typeof raw==='boolean'?(raw?'Sí':'No'):String(raw);
  const key=JSON.stringify([typeof raw,raw]);const group=groups.get(key)??{label,count:0,values:[],rows:[]};group.count++;
  const value=row[config.valueField!];if(typeof value==='number'&&Number.isFinite(value))group.values.push(value);
  if(config.type==='kanban')group.rows.push(row);groups.set(key,group);
 }
 if(groups.size>40)throw new Error('Hay más de 40 grupos. Elige otro campo o reduce los filtros.');
 if(config.type==='kanban'&&rows.length>500)throw new Error('El kanban supera 500 entradas. Reduce los filtros para mostrar todas las tarjetas.');
 const entries=[...groups.values()].map(g=>{const metric=config.metric??'count';const value=metric==='count'?g.count:!g.values.length?null:metric==='sum'?g.values.reduce((a,b)=>a+b,0):metric==='avg'?g.values.reduce((a,b)=>a+b,0)/g.values.length:metric==='min'?Math.min(...g.values):Math.max(...g.values);return {label:g.label,count:g.count,value,...(config.type==='kanban'?{rows:g.rows}:{})};});
 if(config.type==='donut'&&entries.some(g=>g.value!=null&&g.value<0))throw new Error('El gráfico de anillo no admite valores negativos. Usa barras o cambia la métrica.');
 return {type:config.type,groups:entries,total:rows.length,groupLabel:byName.get(config.groupBy!)?.label,valueLabel:config.metric==='count'?'Entradas':byName.get(config.valueField!)?.label,metric:config.metric??'count'};
}
