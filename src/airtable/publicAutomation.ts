/** Redact automation credentials at presentation boundaries; execution uses originals. */
export function publicAutomationValue<T>(value:T):T {
  const safe=structuredClone(value);
  function visit(node:unknown):void {
    if(!node||typeof node!=='object')return;
    if(Array.isArray(node)){for(const child of node)visit(child);return;}
    const record=node as Record<string,unknown>;
    if(typeof record.id==='string'&&record.id.startsWith('auto_')&&typeof record.baseId==='string'&&record.trigger&&Array.isArray(record.actions)){
      for(const action of record.actions)if(action&&typeof action==='object'&&action.type==='webhook'&&typeof action.secret==='string'){
        action.hasSecret=Boolean(action.secret);delete action.secret;
      }
    }
    for(const child of Object.values(record))visit(child);
  }
  visit(safe);return safe;
}
export function publicAutomationJson(value:unknown,_replacer?:null,space?:number):string{return JSON.stringify(publicAutomationValue(value),null,space);}
