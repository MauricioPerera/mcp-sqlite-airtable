export const DEFAULT_TIME_ZONE='America/Mexico_City';
const hour=3600000;
const formatters=new Map();
function formatter(timeZone){if(!formatters.has(timeZone))formatters.set(timeZone,new Intl.DateTimeFormat('en-GB',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}));return formatters.get(timeZone);}
function parts(instant,timeZone){return Object.fromEntries(formatter(timeZone).formatToParts(new Date(instant)).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));}
export function instantToLocal(value,timeZone=DEFAULT_TIME_ZONE){
 const instant=new Date(value);if(Number.isNaN(instant.getTime()))throw new Error('Fecha y hora inválida.');
 const p=parts(instant.getTime(),timeZone);const milliseconds=String(instant.getUTCMilliseconds()).padStart(3,'0');
 return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${milliseconds}`;
}
export function localCandidates(local,timeZone=DEFAULT_TIME_ZONE){
 const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(local);
 if(!match)throw new Error('Escribe una fecha y hora válida.');
 const normalized=`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]||'00'}.${(match[7]||'').padEnd(3,'0')}`;
 const naive=new Date(normalized+'Z').getTime();if(!Number.isFinite(naive)||new Date(naive).toISOString().slice(0,-1)!==normalized)throw new Error('Fecha de calendario u hora inválida.');
 const offsets=new Set();
 for(const step of [-36,-24,-12,0,12,24,36]){const candidate=naive+step*hour,p=parts(candidate,timeZone);const wall=new Date(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`).getTime();offsets.add(wall-Math.floor(candidate/1000)*1000);}
 return [...offsets].map(offset=>naive-offset).filter(candidate=>instantToLocal(candidate,timeZone)===normalized).sort((a,b)=>a-b).map(candidate=>new Date(candidate).toISOString());
}
export function localToInstant(local,timeZone=DEFAULT_TIME_ZONE,occurrence=''){
 const candidates=localCandidates(local,timeZone);
 if(!candidates.length)throw new Error('Esta hora no existe en '+timeZone+' por un cambio de horario. Elige otra hora.');
 if(candidates.length>1&&!['earlier','later'].includes(occurrence))throw new Error('La hora se repite por un cambio de horario. Selecciona la primera o segunda ocurrencia.');
 return occurrence==='later'?candidates.at(-1):candidates[0];
}
