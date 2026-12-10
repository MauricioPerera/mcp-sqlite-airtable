import {DEFAULT_TIME_ZONE,instantToLocal,localToInstant} from './time-zone.js';
export function parseEntryValue(field,raw,layout={}){
 if(field.type==='datetime'){const local=typeof raw==='object'&&raw!==null?raw.local:raw;if(!local)return null;return localToInstant(local,layout.timeZone||DEFAULT_TIME_ZONE,raw?.disambiguation||'');}
 if(field.type==='checkbox')return Boolean(raw);
 if(raw===null||raw===undefined||raw==='')return null;
 if(['number','currency','percent','rating'].includes(field.type)){const value=Number(raw);if(!Number.isFinite(value))throw new Error('Escribe un número válido.');return value;}
 if(field.type==='json'){try{return JSON.parse(raw);}catch{throw new Error('Escribe JSON válido.');}}
 if(field.type==='multi_select'||field.type==='link'&&field.options.multiple){if(Array.isArray(raw))return raw;return String(raw).split(',').map(v=>v.trim()).filter(Boolean);}
 return raw;
}
export function entryInputValue(field,value,layout={}){
 if(value===null||value===undefined)return field.type==='checkbox'?false:'';
 if(field.type==='checkbox')return value===true||value===1||value==='1'||value==='true';
 if(field.type==='json')return JSON.stringify(value,null,2);
 if(field.type==='datetime'){try{return instantToLocal(value,layout.timeZone||DEFAULT_TIME_ZONE);}catch{return '';}}
 if(field.type==='multi_select'||field.type==='link'&&field.options.multiple){if(Array.isArray(value))return value.map(String);try{const parsed=JSON.parse(value);if(Array.isArray(parsed))return parsed.map(String);}catch{}return String(value).split(',').filter(Boolean);}
 return String(value);
}
