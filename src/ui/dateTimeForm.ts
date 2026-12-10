import {DEFAULT_UI_TIME_ZONE} from '../mcp/uiTimeZone.js';

export const datetimeMetadataName=(field:string)=>`_mcp_datetime.${field}`;
const localPattern=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
function localMillis(value:string):number {
  const match=localPattern.exec(value);if(!match)throw new Error('Fecha y hora local inválida.');
  const [,year,month,day,hour,minute,second='0',fraction='0']=match;
  const date=new Date(0);date.setUTCFullYear(Number(year),Number(month)-1,Number(day));date.setUTCHours(Number(hour),Number(minute),Number(second),Number(fraction.padEnd(3,'0')));
  if(date.getUTCFullYear()!==Number(year)||date.getUTCMonth()!==Number(month)-1||date.getUTCDate()!==Number(day)||date.getUTCHours()!==Number(hour)||date.getUTCMinutes()!==Number(minute)||date.getUTCSeconds()!==Number(second))throw new Error('Fecha y hora local inválida.');
  return date.getTime();
}
export function formatDatetimeInput(value:unknown,timeZone=DEFAULT_UI_TIME_ZONE):string {
  if(value===undefined||value===null||value==='')return '';
  const text=String(value);if(localPattern.test(text)){localMillis(text);return text;}
  const date=new Date(text);if(!Number.isFinite(date.getTime()))throw new Error('Fecha y hora guardada inválida.');
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(date).map(p=>[p.type,p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${String(date.getUTCMilliseconds()).padStart(3,'0')}`;
}
export function parseDatetimeForm(raw:unknown,original:unknown,timeZone=DEFAULT_UI_TIME_ZONE):string|null {
  if(raw===''||raw===null)return null;
  if(typeof raw!=='string')throw new Error('Fecha y hora local inválida.');
  const wanted=localMillis(raw);
  // Browsers normalize trailing :00/.000; preserve the original instant and precision on unchanged edits.
  if(typeof original==='string'&&original){
    try{if(localMillis(formatDatetimeInput(original,timeZone))===wanted)return original;}catch{}
  }
  let instant=wanted;
  for(let i=0;i<6;i++){
    const actual=localMillis(formatDatetimeInput(new Date(instant).toISOString(),timeZone));
    if(actual===wanted)return new Date(instant).toISOString();
    instant+=wanted-actual;
  }
  throw new Error('Esta hora no existe en la zona horaria configurada. Elige otra hora.');
}
