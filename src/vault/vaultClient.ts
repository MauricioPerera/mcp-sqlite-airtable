import * as z from 'zod/v4';
import type {EventOccurrence,EventSubscription} from '../types.js';

export const VAULT_PREFIX='vaultref:v1:';
declare const trustedVaultReference:unique symbol;
export type TrustedVaultReference=string & {readonly [trustedVaultReference]:true};
const refSchema=z.object({id:z.string().regex(/^[a-z0-9_]{1,80}$/),actor:z.string().min(1).max(100)}).strict();
const connectionSchema=z.object({id:z.string(),name:z.string(),provider:z.enum(['stripe','standard']),operations:z.array(z.string()),enabled:z.boolean(),qa:z.boolean(),table:z.string().optional(),destination:z.string().optional()}).strict();
export type VaultConnection=z.infer<typeof connectionSchema>;
export const isVaultReference=(value?:string|null)=>Boolean(value?.startsWith(VAULT_PREFIX));
export const vaultReference=(id:string,actor:string):TrustedVaultReference=>(VAULT_PREFIX+Buffer.from(JSON.stringify(refSchema.parse({id,actor}))).toString('base64url')) as TrustedVaultReference;
export function parseVaultReference(value:string){if(!value.startsWith(VAULT_PREFIX)||value.length>1024)throw new Error('Referencia vault inválida.');return refSchema.parse(JSON.parse(Buffer.from(value.slice(VAULT_PREFIX.length),'base64url').toString('utf8')));}
export class VaultOperationError extends Error{constructor(public status:number,public code:string){super(`Vault: ${code}`);}}
function checked<T>(schema:z.ZodType<T>,value:unknown):T{try{return schema.parse(value);}catch{throw new VaultOperationError(503,'response_invalid');}}
export class VaultClient {
  constructor(private readonly origin?:string,private readonly token?:string,private readonly transport:typeof fetch=fetch,private readonly allowLocalTest=false){}
  get configured(){return Boolean(this.origin&&this.token);}
  private endpoint(){
    if(!this.configured)throw new VaultOperationError(503,'not_configured');
    const url=new URL(this.origin!);
    const local=this.allowLocalTest&&url.protocol==='http:'&&url.hostname==='127.0.0.1';
    if(!local&&(url.protocol!=='https:'||!url.hostname.endsWith('.workers.dev')))throw new VaultOperationError(503,'endpoint_invalid');
    if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new VaultOperationError(503,'endpoint_invalid');
    return new URL('/v1/execute',url);
  }
  async execute(actorId:string,operation:'list'|'check'|'verify'|'send'|'qa_emit',connectionId?:string,args:Record<string,unknown>={}){
    const result=await this.transport(this.endpoint(),{method:'POST',redirect:'manual',signal:AbortSignal.timeout(20_000),headers:{'content-type':'application/json',authorization:'Bearer '+this.token},body:JSON.stringify({...args,actorId,operation,connectionId})});
    if(!result.ok){await result.body?.cancel();throw new VaultOperationError(result.status,result.status===401||result.status===403?'operation_denied':result.status===413?'body_too_large':'operation_failed');}
    if(!result.body)throw new VaultOperationError(503,'response_invalid');
    const reader=result.body.getReader();const chunks:Uint8Array[]=[];let size=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536){await reader.cancel();throw new VaultOperationError(503,'response_invalid');}chunks.push(value);}}finally{reader.releaseLock();}
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; } catch { throw new VaultOperationError(503,'response_invalid'); }
  }
  async connections(actor:string){const result=checked(z.object({connections:z.array(connectionSchema)}).strict(),await this.execute(actor,'list'));return result.connections;}
  async connection(actor:string,id:string){const result=checked(z.object({ready:z.literal(true),connection:connectionSchema}).strict(),await this.execute(actor,'check',id));return result.connection;}
  async verify(reference:string,raw:Buffer,headers:Record<string,string|undefined>){
    const ref=parseVaultReference(reference);const connection=await this.connection(ref.actor,ref.id);
    const result=checked(z.object({verified:z.literal(true),bodySha256:z.string().regex(/^[a-f0-9]{64}$/),messageId:z.string().optional()}).strict(),await this.execute(ref.actor,'verify',ref.id,{rawBody:raw.toString('base64'),signature:headers[connection.provider==='stripe'?'stripe-signature':'webhook-signature']??'',messageId:headers['webhook-id'],timestamp:headers['webhook-timestamp']}));
    return result;
  }
  async send(reference:string,event:EventOccurrence){const ref=parseVaultReference(reference);return checked(z.object({delivered:z.literal(true),status:z.number().int().min(200).max(299),eventId:z.string()}).strict(),await this.execute(ref.actor,'send',ref.id,{event}));}
  async emitQa(actor:string,id:string,marker:string){return checked(z.object({emitted:z.literal(true),eventId:z.string(),status:z.literal(200),synthetic:z.literal(true)}).strict(),await this.execute(actor,'qa_emit',id,{marker}));}
}
export const getVaultClient=()=>new VaultClient(process.env.AGENTBASE_VAULT_URL,process.env.AGENTBASE_VAULT_TOKEN);
export async function deliverVaultWebhook(sub:EventSubscription,event:EventOccurrence,onResponse?:(status:number)=>void):Promise<boolean>{if(!sub.webhookSecret)throw new Error('Falta referencia vault.');const result=await getVaultClient().send(sub.webhookSecret,event);onResponse?.(result.status);return result.delivered;}
