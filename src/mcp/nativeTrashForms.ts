import {randomUUID} from 'node:crypto';
import * as z from 'zod/v4';
import {inputRequired,type CallToolResult,type ElicitRequestFormParams,type McpServer} from '@modelcontextprotocol/server';
import {getTrash,type RecordRestoreSelection} from '../db/trashStore.js';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AuthPrincipal} from '../auth/authTypes.js';

type Args={id?:string;table?:string;idColumn?:string;limit:number;offset:number};
type Target={key:string;id:string;table:string;label:string};
type Choice={key:string;id:string|number;label:string};
type Picker={phase:'entry'|'rows';key:string;targets?:Target[];id?:string;table?:string;idColumn?:string;label?:string;rows:Choice[];selected:Array<string|number>;limit:number;offset:number;total:number;error?:string};
type Receipt=Record<string,unknown>;
type Restore=(id:string,selection:RecordRestoreSelection,commit:(receipt:Receipt)=>void)=>unknown;
const result=(output:Receipt):CallToolResult=>({content:[{type:'text',text:JSON.stringify(output)}],structuredContent:output});
const argsSchema=z.object({id:z.string().min(1).optional(),table:z.string().min(1).optional(),idColumn:z.string().min(1).optional(),limit:z.number().int().min(1).max(100).default(25),offset:z.number().int().min(0).default(0)});
const responseSchema=z.object({action:z.enum(['accept','decline','cancel']),content:z.record(z.string(),z.unknown()).optional()});

/** A server-owned session binds paging, selection and the final receipt to one principal. */
export function createNativeTrashPicker(store:SqliteStoreCore,principal:()=>AuthPrincipal,restore:Restore){
  const db=store.getDriver(),trash=getTrash(db);
  db.exec('CREATE TABLE IF NOT EXISTS _mcp_trash_forms (id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,payload TEXT NOT NULL,result_json TEXT,expires_at TEXT NOT NULL)');
  function loadRows(state:Picker){
    const read=(offset:number)=>trash.listRecords(state.id!,principal(),{table:state.table!,idColumn:state.idColumn,limit:state.limit,offset,preview:true});
    let data=read(state.offset);
    if(data.total&&data.offset>=data.total)data=read(Math.floor((data.total-1)/data.limit)*data.limit);
    const idKey=data.rowIdKey;
    state.phase='rows';state.idColumn=data.idColumn;state.label=data.tableLabel;state.offset=data.offset;state.total=data.total;
    state.rows=data.rows.map((row,index)=>{
      const id=row![idKey];if(typeof id!=='number'&&typeof id!=='string')throw new Error('No se puede seleccionar esta clave; utiliza la papelera del Explorador.');
      const label=row!.name??row!.nombre??row!.title??row!.titulo;
      return {key:`r${index}`,id,label:`Registro ${id}${label==null?'':` · ${String(label).slice(0,160)}`}`};
    });
  }
  function prompt(state:Picker):{message:string;schema:ElicitRequestFormParams['requestedSchema']}{
    if(state.phase==='entry')return {message:'Papelera de AgentBase: elige un borrado de registros. Después podrás marcar solo los que quieres restaurar. Esta primera selección no recupera datos.',schema:{type:'object',properties:{target:{type:'string',title:'Borrado que quieres abrir',oneOf:state.targets!.map(t=>({const:t.key,title:t.label}))}},required:['target']}};
    const properties:ElicitRequestFormParams['requestedSchema']['properties']={};
    for(const row of state.rows)properties[row.key]={type:'boolean',title:row.label,default:state.selected.some(id=>String(id)===String(row.id))};
    const actions=[{const:'restore',title:'Restaurar únicamente los seleccionados'}];
    if(state.offset+state.rows.length<state.total)actions.push({const:'next',title:'Página siguiente (conservar selección)'});
    if(state.offset)actions.push({const:'previous',title:'Página anterior (conservar selección)'});
    if(state.selected.length)actions.push({const:'clear',title:'Limpiar toda la selección'});
    properties.action={type:'string',title:'Acción al pulsar Aceptar',oneOf:actions,default:'restore'};
    const from=state.rows.length?state.offset+1:0;
    return {message:[state.error,state.label,`Papelera: ${from}–${state.offset+state.rows.length} de ${state.total} registros pendientes.`,`${state.selected.length} seleccionados al abrir esta página. Marca o desmarca las casillas.`, 'Para cambiar de página, elige la acción correspondiente y pulsa Aceptar: la selección se conserva. Para recuperar, elige «Restaurar únicamente los seleccionados» y acepta. Los demás siguen eliminados. Cancelar o Denegar no restaura nada.'].filter(Boolean).join('\n\n'),schema:{type:'object',properties,required:['action']}};
  }
  function ask(id:string,state:Picker){
    const form=prompt(state);
    db.run('UPDATE _mcp_trash_forms SET payload=? WHERE id=?',JSON.stringify(state),id);
    return inputRequired({requestState:id,inputRequests:{[state.key]:inputRequired.elicit({mode:'form',message:form.message,requestedSchema:form.schema})}});
  }
  return (args:Args,request:{requestState?:string;inputResponses?:Record<string,unknown>})=>{
    const p=principal();let id=request.requestState,state:Picker;
    if(id){
      const saved=db.get<{payload:string;result_json:string|null;expires_at:string}>('SELECT payload,result_json,expires_at FROM _mcp_trash_forms WHERE id=? AND principal_id=?',id,p.id);
      if(!saved)throw new Error('Formulario de papelera no autorizado o inexistente.');
      if(saved.expires_at<new Date().toISOString())throw new Error('Este formulario caducó. Abre otro; los respaldos de la papelera se conservan.');
      if(saved.result_json)return result(JSON.parse(saved.result_json));
      state=JSON.parse(saved.payload) as Picker;
    }else{
      state={phase:'entry',key:randomUUID(),rows:[],selected:[],limit:args.limit,offset:args.offset,total:0};
      const items=trash.list(p).filter(item=>item.kind==='record'&&(!args.id||item.id===args.id));
      if(args.id&&!items.length)throw new Error('No autorizado o no existe este borrado de registros.');
      const targets=items.flatMap(item=>trash.listRecordTables(item.id,p).filter(t=>!args.table||t.table===args.table).map(t=>({key:randomUUID(),id:item.id,table:t.table,label:`${t.label} · ${t.total} pendientes · ${item.deletedAt}`}))).slice(0,200);
      if(!targets.length)return result({restored:false,nativeForm:true,message:'No hay registros recuperables en esa selección de papelera.'});
      if(args.id&&targets.length===1){Object.assign(state,{id:targets[0].id,table:targets[0].table,idColumn:args.idColumn});loadRows(state);}else state.targets=targets;
      id=randomUUID();db.run('INSERT INTO _mcp_trash_forms (id,principal_id,payload,expires_at) VALUES (?,?,?,?)',id,p.id,JSON.stringify(state),new Date(Date.now()+60*60*1000).toISOString());
    }
    // Revalidate current permissions on every round trip, including a cancellation.
    if(state.phase==='rows')trash.listRecords(state.id!,p,{table:state.table!,idColumn:state.idColumn,limit:1,preview:true});
    const raw=request.inputResponses?.[state.key];
    if(!raw)return ask(id,state);
    const response=responseSchema.parse(raw);
    if(response.action!=='accept'){
      const receipt={restored:false,cancelled:true,nativeForm:true};db.run('UPDATE _mcp_trash_forms SET result_json=? WHERE id=?',JSON.stringify(receipt),id);return result(receipt);
    }
    if(state.phase==='entry'){
      const target=state.targets!.find(t=>t.key===response.content?.target);if(!target)throw new Error('El borrado seleccionado no pertenece a este formulario.');
      state.id=target.id;state.table=target.table;state.targets=undefined;state.key=randomUUID();loadRows(state);return ask(id,state);
    }
    const content=response.content??{},allowed=new Set([...state.rows.map(row=>row.key),'action']);
    if(Object.keys(content).some(key=>!allowed.has(key)))throw new Error('La selección contiene controles ajenos a este formulario.');
    const selected=new Map(state.selected.map(value=>[String(value),value]));
    for(const row of state.rows){const checked=Object.hasOwn(content,row.key)?content[row.key]:selected.has(String(row.id));if(typeof checked!=='boolean')throw new Error('Selección de registro inválida.');if(checked)selected.set(String(row.id),row.id);else selected.delete(String(row.id));}
    state.selected=[...selected.values()];state.error=undefined;state.key=randomUUID();
    const action=Object.hasOwn(content,'action')?content.action:'restore';
    if(action==='clear'){state.selected=[];return ask(id,state);}
    if(action==='next'||action==='previous'){
      state.offset=Math.max(0,state.offset+(action==='next'?state.limit:-state.limit));loadRows(state);return ask(id,state);
    }
    if(action!=='restore')throw new Error('Acción de papelera inválida.');
    if(!state.selected.length||state.selected.length>1000){state.error='Marca entre 1 y 1000 registros para restaurar. No se ha recuperado ningún dato.';return ask(id,state);}
    // Keep the user's selection if restoring fails. The receipt is saved in the same transaction as the undo.
    db.run('UPDATE _mcp_trash_forms SET payload=? WHERE id=?',JSON.stringify(state),id);
    let receipt:Receipt|undefined;
    try{
      restore(state.id!,{table:state.table!,idColumn:state.idColumn,rowIds:state.selected},value=>{
        receipt={...value,nativeForm:true};db.run('UPDATE _mcp_trash_forms SET result_json=? WHERE id=?',JSON.stringify(receipt),id!);
      });
    }catch(error){state.error=String(error instanceof Error?error.message:error);loadRows(state);return ask(id,state);}
    if(!receipt)throw new Error('No se confirmó la restauración. La papelera se conserva.');
    return result(receipt);
  };
}

export function attachNativeTrashForms(mcp:McpServer,store:SqliteStoreCore,principal:()=>AuthPrincipal,restore:Restore){
  const pick=createNativeTrashPicker(store,principal,restore);
  mcp.registerTool('agentbase_restore_records_form',{
    title:'Papelera con selección dentro del chat',
    description:'Abre casillas nativas de MCP dentro del chat, incluso en Dot sin soporte para widgets MCP Apps. Sin id permite elegir un borrado; con id y table abre sus registros. Conserva la selección entre páginas. Solo restaura al aceptar la acción «Restaurar únicamente los seleccionados»; cancelar no recupera nada. NO uses include_widget: este flujo utiliza elicitation/create, no un adjunto HTML.',
    inputSchema:argsSchema,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async(args,context)=>{
    const envelope=context.mcpReq.envelope as Record<string,unknown>|undefined;
    const caps=(envelope?.['io.modelcontextprotocol/clientCapabilities']??mcp.server.getClientCapabilities()) as {elicitation?:{form?:unknown;url?:unknown}}|undefined;
    const version=envelope?.['io.modelcontextprotocol/protocolVersion']??mcp.server.getNegotiatedProtocolVersion();
    const form=caps?.elicitation&&(Object.keys(caps.elicitation).length===0||'form'in caps.elicitation);
    if(!form||typeof version!=='string'||version<'2026-07-28')return result({restored:false,nativeForm:false,message:'Este cliente no admite el selector nativo. La papelera con casillas sigue disponible en el Explorador de AgentBase.'});
    const requestState=context.mcpReq.requestState<unknown>();
    if(requestState!==undefined&&typeof requestState!=='string')throw new Error('Estado de formulario inválido.');
    return pick(args,{requestState,inputResponses:context.mcpReq.inputResponses});
  });
}
