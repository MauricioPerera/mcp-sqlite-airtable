import {DEFAULT_TIME_ZONE} from './time-zone.js';
const aliases={single_select:'badge',multi_select:'tags',checkbox:'boolean',long_text:'long_text',lookup:'tags'};
const plain=value=>value==null?'Sin especificar':typeof value==='object'?JSON.stringify(value,null,2):String(value);
const numeric=value=>typeof value==='number'?value:typeof value==='string'&&/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())?Number(value):NaN;
export function badgeColor(value,colors={}){
 const key=String(value).toLowerCase();
 if(Object.hasOwn(colors,String(value)))return colors[String(value)];
 if(/^(disponible|activo|active|available|completado|approved|aprobado|sí|si|true)$/.test(key))return 'green';
 if(/^(reservado|pending|pendiente|en proceso|review)$/.test(key))return 'amber';
 if(/^(cancelado|rechazado|error|inactivo|false|no)$/.test(key))return 'red';
 return 'blue';
}
export function formatRecordValue(value,field={},layout={}){
 if(value===null||value===undefined||value==='')return {kind:'empty',text:'Sin especificar'};
 const locale=layout.locale||'es-MX',options=field.options||{};
 let format=field.format&&field.format!=='auto'?field.format:aliases[field.type]||field.type||'text';
 if(['formula','rollup'].includes(format))format=typeof value==='number'?'number':'text';
 const n=numeric(value),decimals=field.decimals??options.precision;
 const number=(v,d=decimals)=>new Intl.NumberFormat(locale,{maximumFractionDigits:d??2,...(d!==undefined?{minimumFractionDigits:d}:{})}).format(v);
 try{
  if(format==='number'&&Number.isFinite(n))return {kind:'number',text:number(n)};
  if(format==='currency'&&Number.isFinite(n)){
   if(field.currency)return {kind:'currency',text:new Intl.NumberFormat(locale,{style:'currency',currency:field.currency,minimumFractionDigits:decimals??2,maximumFractionDigits:decimals??2}).format(n),detail:field.currency};
   return {kind:'currency',text:(options.currencySymbol??'$')+number(n,decimals??2)};
  }
  if(format==='percent'&&Number.isFinite(n))return {kind:'number',text:number(field.percentScale==='fraction'?n*100:n)+' %'};
  if(format==='date'||format==='datetime'){
   const dateOnly=format==='date'&&/^\d{4}-\d{2}-\d{2}$/.test(String(value));
   const date=new Date(dateOnly?String(value)+'T00:00:00Z':value);
   if(!Number.isNaN(date.getTime()))return {kind:'date',text:new Intl.DateTimeFormat(locale,{day:'numeric',month:'short',year:'numeric',...(format==='datetime'?{hour:'2-digit',minute:'2-digit',timeZoneName:'short'}:{}),...(dateOnly?{timeZone:'UTC'}:{timeZone:layout.timeZone||DEFAULT_TIME_ZONE})}).format(date),iso:date.toISOString()};
  }
  if(format==='boolean'){
   const yes=value===true||value===1||['1','true','sí','si'].includes(String(value).toLowerCase());
   const no=value===false||value===0||['0','false','no'].includes(String(value).toLowerCase());
   if(yes||no)return {kind:'boolean',text:yes?'Sí':'No',color:yes?'green':'slate',yes};
  }
  if(format==='badge')return {kind:'badge',text:plain(value),color:badgeColor(value,field.colors)};
  if(['tags','link'].includes(format)){
   let items=Array.isArray(value)?value:[value];
   if(typeof value==='string'&&value.trim().startsWith('[')){try{const parsed=JSON.parse(value);if(Array.isArray(parsed))items=parsed;}catch{}}
   if(items.every(item=>item===null||['string','number','boolean'].includes(typeof item)))return {kind:'tags',items:items.map(v=>format==='link'?'#'+v:String(v)),text:items.map(String).join(', ')};
   return {kind:'json',text:plain(value)};
  }
  if(format==='rating'&&Number.isFinite(n))return {kind:'rating',value:Math.max(0,Math.min(n,options.max??5)),max:options.max??5,text:`${n} de ${options.max??5}`};
  if(format==='email'&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value)))return {kind:'link',text:String(value),href:'mailto:'+encodeURIComponent(String(value))};
  if(format==='phone'&&/^\+?[0-9(). -]{5,}$/.test(String(value)))return {kind:'link',text:String(value),href:'tel:'+String(value).replace(/[^+\d]/g,'')};
  if(format==='url'){
   const url=new URL(String(value));
   if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password)return {kind:'link',text:url.hostname+url.pathname.replace(/\/$/,''),href:url.href,external:true};
  }
  if(format==='json'){
   let parsed=value;if(typeof value==='string'){try{parsed=JSON.parse(value);}catch{}}
   return {kind:'json',text:typeof parsed==='string'?parsed:JSON.stringify(parsed,null,2)};
  }
 }catch{/* Invalid values remain readable text; never guess a conversion. */}
 return {kind:format==='long_text'?'long_text':'text',text:plain(value)};
}
