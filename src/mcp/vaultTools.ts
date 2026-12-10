import * as z from 'zod/v4';
import type {McpServer} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {EventHub} from '../events/eventHub.js';
import type {AirtableEngine} from '../airtable/airtableEngine.js';
import type {AuthStore} from '../auth/authStore.js';
import {assertPermission,canPerform,type AuthPrincipal} from '../auth/authTypes.js';
import {getVaultClient,vaultReference,type VaultConnection} from '../vault/vaultClient.js';
import {getWebhookManager} from '../events/webhookManager.js';
import {CrudOperationSchema,type DbEventRecord} from '../types.js';
import {toEventOccurrence} from '../events/filterEngine.js';

export function attachVaultTools(mcp:McpServer,store:SqliteStoreCore,hub:EventHub,principal:()=>AuthPrincipal,airtable?:AirtableEngine,auth?:AuthStore,origin?:string){
  const result=(data:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data});
  const id=z.string().regex(/^[a-z0-9_]{1,80}$/);
  const visible=(c:VaultConnection)=>!c.table?canPerform(principal(),'admin'):canPerform(principal(),'read',{physicalTable:c.table})&&canPerform(principal(),'events',{physicalTable:c.table});
  const connection=async(connectionId:string)=>{const c=await getVaultClient().connection(principal().id,connectionId);if(!visible(c))throw new Error('No tienes acceso a los datos de esta conexión.');return c;};
  mcp.registerTool('vault_status',{title:'Estado del vault externo',description:'Comprueba si AgentBase tiene configurado el ejecutor externo. Nunca devuelve credenciales, tokens ni la configuración privada.',inputSchema:z.object({}),annotations:{readOnlyHint:true}},async()=>{assertPermission(principal(),'admin');return result({configured:getVaultClient().configured,storage:'Cloudflare Secrets Store',execution:'external',readSecretAvailable:false,administration:'independent'});});
  mcp.registerTool('vault_list_connections',{title:'Conexiones seguras disponibles',description:'Lista únicamente conexiones y operaciones autorizadas en el ejecutor externo. Devuelve metadatos, nunca secretos. Los permisos se validan también fuera del VPS.',inputSchema:z.object({}),annotations:{readOnlyHint:true}},async()=>result({connections:(await getVaultClient().connections(principal().id)).filter(visible)}));
  mcp.registerTool('vault_check_connection',{title:'Comprobar una conexión segura',description:'Comprueba que la conexión autorizada tiene una credencial con formato válido en el vault externo. No valida la cuenta contra Stripe ni devuelve el secreto.',inputSchema:z.object({connectionId:id}),annotations:{readOnlyHint:true}},async({connectionId})=>result({ready:true,connection:await connection(connectionId)}));
  mcp.registerTool('vault_create_incoming_webhook',{title:'Recibir un webhook usando el vault',description:'Crea un receptor con una credencial externa ya aprovisionada. Guarda solo una referencia. Sin table crea una bandeja. Admite Stripe y Standard Webhooks. Admin requerido; no acepta secretos.',inputSchema:z.object({connectionId:id,name:z.string().min(1).max(120),table:z.string().min(1).max(160).optional(),payloadColumn:z.string().min(1).max(100).optional(),mapping:z.record(z.string(),z.string()).optional(),eventTypes:z.array(z.string().max(256)).max(100).optional(),enabled:z.boolean().default(true)}),annotations:{readOnlyHint:false,destructiveHint:false}},async({connectionId,...input})=>{
    assertPermission(principal(),'admin');const c=await connection(connectionId);if(!c.operations.includes('verify'))throw new Error('La conexión no permite verificar firmas.');
    return result(getWebhookManager(store,hub,airtable,auth).createIncoming(principal(),{...input,provider:c.provider,trustedVaultReference:vaultReference(c.id,principal().id)},origin));
  });
  mcp.registerTool('vault_create_outgoing_webhook',{title:'Enviar eventos usando el vault',description:'Vincula una tabla con el destino y la credencial fijados por el administrador externo. Usa la cola persistente de reintentos. No permite cambiar URL, encabezados o claves desde el agente.',inputSchema:z.object({connectionId:id,name:z.string().min(1).max(120),enabled:z.boolean().default(true),operations:z.array(CrudOperationSchema).min(1).default(['create','update','delete'])}),annotations:{readOnlyHint:false,destructiveHint:false}},async({connectionId,...input})=>{
    assertPermission(principal(),'admin');const c=await connection(connectionId);if(!c.operations.includes('send')||!c.table||!c.destination||c.provider!=='standard')throw new Error('La conexión no está preparada para enviar eventos.');
    return result(getWebhookManager(store,hub,airtable,auth).createOutgoing(principal(),{...input,table:c.table,url:c.destination,trustedVaultReference:vaultReference(c.id,principal().id)},origin));
  });
  mcp.registerTool('vault_send_db_event',{title:'Enviar un evento autorizado con una credencial externa',description:'Envía un evento persistido de una tabla autorizada. El cuerpo se obtiene del registro de eventos del servidor, no de argumentos libres. El destino y el secreto los controla el ejecutor externo.',inputSchema:z.object({connectionId:id,eventId:z.string().min(1).max(256)}),annotations:{readOnlyHint:false,destructiveHint:false}},async({connectionId,eventId})=>{
    const c=await connection(connectionId);if(!c.table||!c.operations.includes('send'))throw new Error('La conexión no permite enviar eventos.');
    assertPermission(principal(),'read',{physicalTable:c.table});assertPermission(principal(),'events',{physicalTable:c.table});
    const row=store.getDriver().get<{seq:number;event_id:string;table_name:string;operation:string;row_id:string;before_json:string|null;after_json:string|null;changed_fields_json:string;created_at:string}>('SELECT * FROM _mcp_events WHERE event_id=? AND table_name=?',eventId,c.table);
    if(!row)throw new Error('El evento no existe en la tabla autorizada.');
    const event:DbEventRecord={seq:row.seq,eventId:row.event_id,table:row.table_name,operation:CrudOperationSchema.parse(row.operation),rowId:row.row_id,before:row.before_json?JSON.parse(row.before_json):null,after:row.after_json?JSON.parse(row.after_json):null,changedFields:JSON.parse(row.changed_fields_json),timestamp:row.created_at};
    return result(await getVaultClient().send(vaultReference(c.id,principal().id),store.presentEventOccurrence(toEventOccurrence(event),{principal:principal(),table:c.table})));
  });
  mcp.registerTool('vault_test_incoming',{title:'Probar una recepción con secreto ciego',description:'Solo para conexiones QA habilitadas por el operador externo: el ejecutor fabrica un evento sintético y lo firma sin revelar el secreto. El destino de prueba está fijado fuera del VPS. No prueba una cuenta Stripe real.',inputSchema:z.object({connectionId:id,marker:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)}),annotations:{readOnlyHint:false,destructiveHint:false}},async({connectionId,marker})=>{assertPermission(principal(),'admin');const c=await connection(connectionId);if(!c.qa||!c.operations.includes('qa_emit'))throw new Error('Esta conexión no admite pruebas sintéticas.');return result(await getVaultClient().emitQa(principal().id,c.id,marker));});
}
