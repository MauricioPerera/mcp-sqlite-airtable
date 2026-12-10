import {afterEach,describe,it,expect,vi} from 'vitest';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AuthStore} from '../src/auth/authStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {VaultClient,vaultReference} from '../src/vault/vaultClient.js';

describe('Vault integration and credential presentation boundaries',()=>{
 const cleanup:Array<()=>unknown>=[];
 afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();vi.restoreAllMocks();vi.unstubAllEnvs();});
 async function fixture(){
  const secret='whsec_'+randomBytes(32).toString('hex'),calls:Record<string,unknown>[]=[];
  const connections=[{id:'stripe_qa',name:'Stripe QA',provider:'stripe',operations:['verify','check'],enabled:true,qa:true},{id:'send_qa',name:'Send QA',provider:'standard',operations:['send','check'],enabled:true,qa:true,table:'vault_qa__events',destination:'https://receiver.example.com/hook'}];
  const original=globalThis.fetch;
  vi.stubEnv('AGENTBASE_VAULT_URL','https://vault-test.workers.dev');vi.stubEnv('AGENTBASE_VAULT_TOKEN','broker-only-test');
  vi.spyOn(globalThis,'fetch').mockImplementation(async(input,options)=>{
   if(String(input).startsWith('https://vault-test.workers.dev/')){
    const body=JSON.parse(String(options?.body));calls.push(body);const c=connections.find(c=>c.id===body.connectionId);
    if(body.actorId!=='root')return Response.json(body.operation==='list'?{connections:[]}:{error:'denied'},{status:body.operation==='list'?200:403});
    if(body.operation==='list')return Response.json({connections});
    if(!c)return Response.json({error:'denied'},{status:403});
    if(body.operation==='check')return Response.json({ready:true,connection:c});
    if(body.operation==='verify'){
     const raw=Buffer.from(body.rawBody,'base64');const parts=Object.fromEntries(String(body.signature).split(',').map(p=>p.split('=')));
     const expected=createHmac('sha256',secret).update(parts.t+'.').update(raw).digest('hex');
     if(parts.v1!==expected)return Response.json({error:'invalid'},{status:401});
     return Response.json({verified:true,bodySha256:createHash('sha256').update(raw).digest('hex')});
    }
    if(body.operation==='send')return Response.json({delivered:true,status:204,eventId:body.event.eventId});
    return Response.json({error:'denied'},{status:403});
   }
   return original(input,options);
  });
  const hub=new EventHub();const store=new SqliteStore(':memory:',event=>hub.publishDbEvent(event,store.listSubscriptions()));const auth=new AuthStore(store.getDriver());
  store.createTable('vault_qa__events',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'note',type:'TEXT'}]);
  const http=await startHttpServer({store,hub,authStore:auth,host:'127.0.0.1',port:0,apiToken:'vault-root-test'});cleanup.push(()=>store.close(),()=>http.close());
  async function connect(token:string){const client=new Client({name:'vault-test',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl),{requestInit:{headers:{Authorization:'Bearer '+token}}}));cleanup.push(()=>client.close());return client;}
  const root=await connect('vault-root-test');const call=async(name:string,args:Record<string,unknown>={})=>{const r=await root.callTool({name,arguments:args});expect(r.isError).not.toBe(true);return r;};
  return{store,auth,http,root,connect,call,secret,calls};
 }
 it('stores only an opaque reference and verifies a signed incoming payload externally, exactly once',async()=>{
  const {store,http,call,secret}=await fixture();const created=await call('vault_create_incoming_webhook',{connectionId:'stripe_qa',name:'Blind Stripe QA'});const hook=(created.structuredContent as any).webhook;
  expect(hook.credentialMode).toBe('vault');expect(JSON.stringify(created)).not.toContain(secret);expect((created.structuredContent as any).signingSecret).toBeUndefined();
  const stored=store.getDriver().get<{secret:string}>('SELECT secret FROM _mcp_webhooks WHERE id=?',hook.id)!;expect(stored.secret).toMatch(/^vaultref:v1:/);
  const body=JSON.stringify({id:'evt_test',type:'checkout.session.completed',data:{object:{marker:'válido',zero:0,flag:false}}});const timestamp=String(Math.floor(Date.now()/1000));
  const signature='t='+timestamp+',v1='+createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex');
  const post=(text=body,sig=signature)=>fetch(http.url+hook.path,{method:'POST',headers:{'content-type':'application/json','stripe-signature':sig},body:text});
  expect((await post()).status).toBe(200);expect((await(await post()).json()).duplicate).toBe(true);expect(store.readRecords(hook.table_name).rows).toHaveLength(1);
  expect((await post(body+' ')).status).toBe(401);expect(store.readRecords(hook.table_name).rows).toHaveLength(1);
 });
 it('delivers a database event through the durable outbox without local signing keys',async()=>{
  const {store,call,calls}=await fixture();const created=await call('vault_create_outgoing_webhook',{connectionId:'send_qa',name:'Blind outgoing QA',operations:['create']});const hook=(created.structuredContent as any).webhook;
  const inserted=store.createRecord('vault_qa__events',{note:'synthetic'});
  await vi.waitFor(()=>expect(calls.some(c=>c.operation==='send'&&(c.event as any)?.eventId===inserted.event.eventId)).toBe(true));
  await vi.waitFor(()=>expect(store.getDriver().get<{state:string}>('SELECT state FROM _mcp_webhook_outbox WHERE subscription_id=? AND event_id=?',hook.id,inserted.event.eventId)?.state).toBe('delivered'));
  expect(store.getDriver().get<{last_status:number}>('SELECT last_status FROM _mcp_webhook_outbox WHERE subscription_id=? AND event_id=?',hook.id,inserted.event.eventId)?.last_status).toBe(204);
  const subscription=store.getSubscription(hook.id)!;expect(subscription.webhookSecret).toMatch(/^vaultref:/);
  const sent=await call('vault_send_db_event',{connectionId:'send_qa',eventId:inserted.event.eventId});expect(sent.structuredContent).toMatchObject({delivered:true,eventId:inserted.event.eventId});
  expect((await call('vault_list_connections')).structuredContent).toHaveProperty('connections');
 });
 it('rejects forged references and does not trust actor names supplied by a client',async()=>{
  const {auth,root,connect}=await fixture();const reader=auth.createUser({name:'reader-vault',role:'read_only'});const client=await connect(reader.token);
  const result=await client.callTool({name:'vault_list_connections',arguments:{actorId:'root'}});expect(result.structuredContent).toMatchObject({connections:[]});
  const forged=await root.callTool({name:'events_subscribe',arguments:{table:'vault_qa__events',webhookUrl:'https://receiver.example.com/hook',webhookSecret:vaultReference('send_qa','root')}});expect(forged.isError).toBe(true);
 });
 it('redacts automation secrets in create/list/schema/resources and REST while retaining the execution credential',async()=>{
  const {http,store,root,call,secret}=await fixture();await call('at_create_base',{id:'vault_qa',name:'QA'});
  const created=await call('at_create_automation',{baseId:'vault_qa',name:'Protected automation',enabled:false,trigger:{table:'*',operations:['create']},actions:[{type:'webhook',url:'https://example.com/hook',secret}]});
  for(const result of [created,await call('at_list_automations',{baseId:'vault_qa'}),await call('at_get_base_schema',{baseId:'vault_qa'})])expect(JSON.stringify(result)).not.toContain(secret);
  const resource=await root.readResource({uri:'sqlite://automations/'+(created.structuredContent as any).automation.id+'/runs'});expect(JSON.stringify(resource)).not.toContain(secret);
  const api=await fetch(http.url+'/api/v1/bases/vault_qa',{headers:{authorization:'Bearer vault-root-test'}});expect(api.status).toBe(200);expect(await api.text()).not.toContain(secret);
  expect(store.getDriver().get<{actions_json:string}>('SELECT actions_json FROM _mcp_automations')!.actions_json).toContain(secret);
 });
 it('rejects unexpected executor fields, malformed JSON and non-worker destinations without exposing the response',async()=>{
  const secret='never-return-this-synthetic-secret';const ref=vaultReference('qa','root');
  const client=new VaultClient('https://vault-test.workers.dev','broker',async()=>Response.json({connections:[],secret}));await expect(client.connections('root')).rejects.toThrow('response_invalid');
  const broken=new VaultClient('https://vault-test.workers.dev','broker',async()=>new Response(secret));await expect(broken.connections('root')).rejects.toThrow('response_invalid');
  const privateUrl=new VaultClient('http://169.254.169.254','broker');await expect(privateUrl.connections('root')).rejects.toThrow('endpoint_invalid');expect(ref).not.toContain(secret);
 });
});
