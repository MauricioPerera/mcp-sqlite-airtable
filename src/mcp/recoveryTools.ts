import { randomUUID } from 'node:crypto';
import {attachNativeTrashForms} from './nativeTrashForms.js';
import { AGENTBASE_UI_URI } from './appSurface.js';
import * as z from 'zod/v4';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { createElicitInput, requestFormInput, type OpenAIForm } from '@openai/mcp-extensions/server';
import { getTrash } from '../db/trashStore.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import { assertPermission, type AuthPrincipal } from '../auth/authTypes.js';
import type { EventHub } from '../events/eventHub.js';

const result=(output:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(output)}],structuredContent:output});
export function attachRecoveryTools(mcp:McpServer,store:SqliteStoreCore,hub:EventHub,principal:()=>AuthPrincipal,airtable?:AirtableEngine):void {
  mcp.registerTool('agentbase_test_extreme_alert',{
    title:'Probar aviso extremo de la papelera',description:'Emite una alerta sintética marcada test=1 para verificar la suscripción de Dot. No provoca fallos ni elimina datos.',
    inputSchema:z.object({code:z.enum(['disk_pressure','backup_verification_failed','restore_conflict','operation_failed','large_operation','slow_operation'])}),annotations:{readOnlyHint:false,destructiveHint:false},
  },async({code})=>{assertPermission(principal(),'admin');const id=randomUUID();store.publishTrashAlert({id,code,severity:['large_operation','slow_operation','restore_conflict'].includes(code)?'warning':'critical',operation:'test',kind:'test',rows:0,bytes:0,durationMs:0,timestamp:new Date().toISOString(),test:true});return result({emitted:true,id,test:true});});
  const trash=getTrash(store.getDriver());
  const legacy=createElicitInput(mcp);
  async function form(context:ServerContext,key:string,message:string,requestedSchema:OpenAIForm) {
    const envelope=context.mcpReq.envelope as Record<string,unknown>|undefined;
    const version=envelope?.['io.modelcontextprotocol/protocolVersion']??mcp.server.getNegotiatedProtocolVersion();
    const caps=envelope?.['io.modelcontextprotocol/clientCapabilities']??mcp.server.getClientCapabilities();
    const extended=z.object({extensions:z.object({'openai/elicitation':z.object({form:z.object({})})})}).safeParse(caps).success;
    const modern=typeof version==='string'&&version>='2026-07-28';
    const core=z.object({elicitation:z.object({form:z.object({})})}).safeParse(caps).success;
    if(!extended||(modern&&!core))return null;
    if(modern)return requestFormInput(context,{key,mode:'form',message,requestedSchema});
    return legacy(context,{mode:'form',message,requestedSchema});
  }
  function restore(id:string,selection?:{table:string;rowIds:Array<string|number>;idColumn?:string},commit?:(receipt:Record<string,unknown>)=>void) {
    const execute=()=>commit?store.withTransaction(()=>{const receipt=store.restoreFromTrash(id,principal(),selection);commit(receipt);return receipt;}):store.restoreFromTrash(id,principal(),selection);
    const restored=airtable?airtable.withAutomationsSuppressed(execute):execute();
    if(restored.restored){store.notifySchemaChanged();hub.notifyResourcesListChanged();for(const table of restored.tables??[])hub.notifyResourceUpdated(`sqlite://tables/${table}`);}
    return result({...restored});
  }
  attachNativeTrashForms(mcp,store,principal,restore);
  const viewInput=z.object({name:z.string().trim().min(1).max(100),type:z.enum(['grid','list','kanban']),columns:z.array(z.string()).min(1),groupBy:z.string().optional()});
  function saveView(baseId:string,table:string,content:unknown) {
    if(!airtable)throw new Error('Vistas no disponibles.');
    assertPermission(principal(),'read',{baseId,table});
    assertPermission(principal(),'schema',{baseId,table});
    const input=viewInput.parse(content);
    const current=airtable.getTable(baseId,table).fields.map(f=>f.name);
    if(input.columns.some(c=>!current.includes(c))||(input.groupBy&&!current.includes(input.groupBy)))throw new Error('Las columnas cambiaron; vuelve a abrir el formulario.');
    if(input.type==='kanban'&&!input.groupBy)throw new Error('Selecciona un campo de agrupación para Kanban.');
    const view=airtable.createView({baseId,tableSlug:table,name:input.name,type:input.type,visibleFields:[...new Set(input.columns)],...(input.groupBy?{groupBy:input.groupBy}:{})});
    return result({created:true,view});
  }
  mcp.registerTool('agentbase_submit_view_form',{title:'Guardar formulario de vista',inputSchema:viewInput.extend({baseId:z.string(),table:z.string().min(1)}),annotations:{readOnlyHint:false,destructiveHint:false},_meta:{ui:{visibility:['app']}}},async({baseId,table,...input})=>saveView(baseId,table,input));
  mcp.registerTool('trash_list',{
    _meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI},
    title:'Papelera de AgentBase',description:'Lista objetos eliminados que puedes restaurar: registros, campos, tablas, bases, vistas, comentarios, automatizaciones, páginas, usuarios y suscripciones. Sin caducidad automática.',
    inputSchema:z.object({kind:z.string().optional()}),annotations:{readOnlyHint:true,destructiveHint:false},
  },async({kind})=>result({trash:trash.list(principal()).filter(item=>!kind||item.kind===kind).map(item=>({...item,...(item.kind==='record'?{recordTables:trash.listRecordTables(item.id,principal())}:{})}))}));
  mcp.registerTool('trash_restore',{
    title:'Restaurar desde la papelera',description:'Restaura un objeto y los cambios relacionados de forma atómica. Si hay conflictos conserva la papelera sin sobrescribir datos. Los usuarios vuelven deshabilitados y con sus tokens revocados.',
    inputSchema:z.object({id:z.string().min(1)}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true},
  },async({id})=>restore(id));
  mcp.registerTool('trash_list_records',{
    _meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI},
    title:'Ver registros de un borrado masivo',description:'Abre la UI con casillas para elegir registros y lista únicamente los aún eliminados de una entrada de papelera. Usa preview:true para una vista previa acotada que resume textos largos y binarios; conserva el respaldo completo. Usa table como nombre físico SQLite; devuelve idColumn y rowIdKey. Requiere permiso sobre la entrada y sus dependencias.',
    inputSchema:z.object({id:z.string().min(1),table:z.string().min(1),idColumn:z.string().min(1).optional(),columns:z.array(z.string().min(1)).min(1).max(100).optional(),limit:z.number().int().min(1).max(100).default(25),offset:z.number().int().min(0).default(0),preview:z.boolean().default(false)}),annotations:{readOnlyHint:true,destructiveHint:false},
  },async({id,...options})=>result(trash.listRecords(id,principal(),options)));
  mcp.registerTool('trash_restore_records',{
    title:'Restaurar registros concretos de un borrado masivo',description:'Recupera solo los rowIds elegidos de una entrada de papelera; conserva los demás bajo el mismo id. Usa table físico e idColumn de trash_list_records. Recupera comentarios y enlaces de Airtable atribuibles a esos registros; rechaza conflictos y efectos que no pueda separar con seguridad. No crea registros nuevos ni restaura otras entradas.',
    inputSchema:z.object({id:z.string().min(1),table:z.string().min(1),rowIds:z.array(z.union([z.string(),z.number()])).min(1).max(1000),idColumn:z.string().min(1).optional()}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true},
  },async({id,...selection})=>restore(id,selection));
  mcp.registerTool('agentbase_restore_form',{
    _meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI},
    title:'Elegir un objeto para restaurar',description:'Abre un formulario extendido con los objetos recuperables. Espera la selección del usuario; cancelar no modifica nada.',
    inputSchema:z.object({}),annotations:{readOnlyHint:false,destructiveHint:false},
  },async(_args,context)=>{
    const items=trash.list(principal());
    if(!items.length)return result({restored:false,message:'La papelera está vacía.'});
    const schema:OpenAIForm={type:'object',properties:{id:{type:'string',title:'Objeto que quieres restaurar',oneOf:items.slice(0,100).map(item=>({const:item.id,title:item.label,description:`${item.kind} · ${item.deletedAt}`}))}},required:['id']};
    const answer=await form(context,'restore','Selecciona un objeto de la papelera. La restauración verificará dependencias y conflictos.',schema);
    if(!answer)return result({form:{kind:'restore',schema}});
    if('resultType' in answer)return answer;
    if(answer.action!=='accept')return result({restored:false,cancelled:true});
    const id=z.string().parse(answer.content?.id);
    if(!items.some(item=>item.id===id))throw new Error('El objeto seleccionado ya no está disponible.');
    return restore(id);
  });
  mcp.registerTool('agentbase_create_view_form',{
    _meta:{ui:{resourceUri:AGENTBASE_UI_URI},'openai/outputTemplate':AGENTBASE_UI_URI},
    title:'Crear vista con formulario',description:'Muestra un formulario extendido para nombrar una vista y elegir diseño y columnas. Solo guarda al aceptar. Revalida permisos y columnas al recibir la respuesta.',
    inputSchema:z.object({baseId:z.string().default('default'),table:z.string().min(1)}),annotations:{readOnlyHint:false,destructiveHint:false},
  },async({baseId,table},context)=>{
    if(!airtable)throw new Error('Vistas no disponibles.');
    assertPermission(principal(),'read',{baseId,table});
    assertPermission(principal(),'schema',{baseId,table});
    const info=airtable.getTable(baseId,table);
    const columns=info.fields.map(f=>f.name);
    const schema:OpenAIForm={type:'object',properties:{
      name:{type:'string',title:'Nombre de la vista',minLength:1,maxLength:100,'x-openai-suggestions':[{const:`Vista de ${table}`,title:`Vista de ${table}`}]},
      type:{type:'string',title:'Diseño',default:'grid',oneOf:[{const:'grid',title:'Tabla',description:'Filas y columnas.'},{const:'list',title:'Lista',description:'Una ficha por registro.'},{const:'kanban',title:'Kanban',description:'Agrupa tarjetas por un campo.'}]},
      columns:{type:'array',title:'Columnas visibles',minItems:1,maxItems:columns.length,items:{type:'string',enum:columns},default:columns},
      groupBy:{type:'string',title:'Campo de agrupación',default:'',oneOf:[{const:'',title:'Sin agrupación'},...columns.map(name=>({const:name,title:name}))]},
    },required:['name','type','columns']};
    const answer=await form(context,'view',`Configura una vista de ${baseId}.${table}.`,schema);
    if(!answer)return result({form:{kind:'view',schema,baseId,table}});
    if('resultType' in answer)return answer;
    if(answer.action!=='accept')return result({created:false,cancelled:true});
    return saveView(baseId,table,answer.content);
  });
}
