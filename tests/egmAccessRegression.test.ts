import {UiStore} from '../src/ui/uiStore.js';
import {handleUiRequest} from '../src/ui/htmxRouter.js';
import {afterEach,expect,it,vi} from 'vitest';
import {createHash,randomBytes} from 'node:crypto';
import {createServer,request as httpRequest} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {InMemoryTransport} from '@modelcontextprotocol/server';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {AuthStore} from '../src/auth/authStore.js';
import {OAuthStore,OAUTH_TOKEN_PREFIX} from '../src/auth/oauthServer.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole,type AuthPrincipal} from '../src/auth/authTypes.js';
import {runWithPrincipal} from '../src/auth/authContext.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {getWebhookManager} from '../src/events/webhookManager.js';
import {startWebhookOutbox} from '../src/events/webhookOutbox.js';
import {verifyStandardWebhookCallback} from '../src/events/webhookDispatcher.js';
import {createSqliteMcpServer} from '../src/mcp/createServer.js';
import {handleRestApiRequest} from '../src/api/restApi.js';
import {encodeCursor} from '../src/types.js';
const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function fixture(){const hub=new EventHub({allowPrivateWebhooks:true});let store:SqliteStore;store=new SqliteStore(':memory:',event=>hub.publishDbEvent(event,store.listSubscriptions()));const at=new AirtableEngine(store,hub),auth=new AuthStore(store.getDriver()),oauth=new OAuthStore(store.getDriver());cleanup.push(()=>{at.dispose();store.close();});store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);return{hub,store,at,auth,oauth};}
async function serverFixture(){const f=fixture(),token='synthetic-egm-root-credential';const http=await startHttpServer({store:f.store,hub:f.hub,airtable:f.at,authStore:f.auth,apiToken:token,host:'127.0.0.1',port:0});cleanup.push(()=>http.close());
 const client=new Client({name:'egm-regression',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl),{requestInit:{headers:{authorization:'Bearer '+token}}}));cleanup.push(()=>client.close());return{...f,http,token,client};}
function oauthGrant(f:ReturnType<typeof fixture>,p:AuthPrincipal){
 const raw=OAUTH_TOKEN_PREFIX+randomBytes(24).toString('base64url'),hash=createHash('sha256').update(raw).digest('hex');
 f.store.getDriver().run('INSERT INTO _mcp_oauth_tokens VALUES(?,?,?,?,?,?,?,?,?,?)',hash,'access','synthetic-client','http://localhost/mcp','mcp:full',p.isRootAdmin?'root':'user',p.isRootAdmin?null:p.id,null,Math.floor(Date.now()/1000)+3600,Math.floor(Date.now()/1000));return{raw,hash};
}
it('EGM-01 rejects reserved references through both public registration interfaces before persistence',async()=>{
 const f=await serverFixture(),secret='vaultref:v1:synthetic-reserved-input';
 const tool=await f.client.callTool({name:'events_subscribe',arguments:{table:'items',webhookUrl:'https://receiver.example.test/hook',webhookSecret:secret}});expect(tool.isError).toBe(true);
 const response=await fetch(f.http.mcpUrl,{method:'POST',headers:{authorization:'Bearer '+f.token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'events/subscribe'},body:JSON.stringify({jsonrpc:'2.0',id:7,method:'events/subscribe',params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'egm',version:'1'}},name:'sqlite.record.changed',arguments:{table:'items'},delivery:{mode:'webhook',url:'https://receiver.example.test/hook',secret}}})});
 expect((await response.json() as any).error).toBeTruthy();expect(f.store.listSubscriptions()).toHaveLength(0);
});
it('EGM-02 revocation, rotation and permissions stop future and queued generic deliveries',async()=>{
 const f=fixture(),made=f.auth.createUser({name:'synthetic_owner',role:'read_write'}),p=f.auth.authenticateToken(made.token)!;
 const sent=vi.fn(async()=>true),outbox=startWebhookOutbox(f.store,f.hub,{deliver:sent});cleanup.push(()=>outbox.close());
 const sub=runWithPrincipal(p,()=>f.store.createSubscription({table:'items',webhookUrl:'https://receiver.example.test/hook'}));
 f.store.createRecord('items',{name:'queued'});f.auth.updateUser(p.id,{enabled:false});await new Promise(resolve=>setImmediate(resolve));expect(sent).not.toHaveBeenCalled();expect(outbox.list()[0].state).toBe('blocked');
 f.auth.updateUser(p.id,{enabled:true});f.auth.rotateUserToken(p.id);expect(f.store.isSubscriptionAuthorized(f.store.getSubscription(sub.id)!)).toBe(false);
});
it('EGM-02 binds OAuth callback grants and safely migrates attributable historical callbacks',()=>{
 const f=fixture(),grant=oauthGrant(f,root);const sub=f.store.createSubscription({table:'items',authorizationId:grant.hash,webhookUrl:'https://receiver.example.test/hook'});
 expect(f.store.isSubscriptionAuthorized(sub)).toBe(true);f.oauth.revokeToken(grant.raw);expect(f.store.isSubscriptionAuthorized(sub)).toBe(false);
 const url='https://receiver.example.test/legacy',ops=['create','update','delete'],filters:unknown[]=[];
 const id='sub_'+createHash('sha256').update(JSON.stringify(['root',url,'sqlite.record.changed','items',ops,filters])).digest('hex').slice(0,32);
 f.store.createSubscription({id,table:'items',webhookUrl:url});f.store.getDriver().run('UPDATE _mcp_subscriptions SET owner_id=NULL,owner_epoch=NULL WHERE id=?',id);f.store.migrateLegacySubscriptionOwners();expect(f.store.isSubscriptionAuthorized(f.store.getSubscription(id)!)).toBe(true);
 const unknown=f.store.createSubscription({table:'items',webhookUrl:url});f.store.getDriver().run('UPDATE _mcp_subscriptions SET owner_id=NULL,owner_epoch=NULL WHERE id=?',unknown.id);f.store.migrateLegacySubscriptionOwners();expect(f.store.isSubscriptionAuthorized(f.store.getSubscription(unknown.id)!)).toBe(false);
});
it('EGM-03 invalidated request credentials discard queued REST snapshots and close the stream',async()=>{
 const f=fixture();let valid=true;const p={...root,resolveCurrent:()=>valid?root:null};
 const response=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?table=items&heartbeatMs=0'),{store:f.store,hub:f.hub,airtable:f.at,principal:p}),reader=response.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));await reader.read();f.store.createRecord('items',{name:'queued before revocation'});valid=false;f.store.createRecord('items',{name:'after revocation'});await expect(reader.read()).rejects.toThrow(/revocad|expirad/i);
});
it('EGM-05 and EGM-15 enforce events permission inside restricted history scans and bind opaque progress',async()=>{
 const f=fixture();f.store.createTable('denied',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);f.store.createRecord('denied',{name:'hidden'});f.store.createRecord('items',{name:'visible'});
 const made=f.auth.createUser({name:'synthetic_reader',role:'custom',permissions:{actions:['read','events'],tableRules:[{table:'denied',actions:['read']}]}}),p=f.auth.authenticateToken(made.token)!;
 const options={table:'*',principal:p,cursor:encodeCursor(0)};const polled=f.store.pollEvents(options);expect(polled.occurrences.map(o=>o.data.table)).toEqual(['items']);expect(polled.cursor).toMatch(/^scan1\./);expect(()=>f.store.pollEvents({...options,table:'items',cursor:polled.cursor})).toThrow(/Cursor/);
 const response=await handleRestApiRequest(new Request('http://localhost/api/v1/events?table=*'),{store:f.store,hub:f.hub,airtable:f.at,principal:p});const data=await response.json() as any;expect(data.occurrences.map((o:any)=>o.data.table)).toEqual(['items']);expect(data.cursor).toMatch(/^scan1\./);
});
it('EGM-16 the real callback verifier and receiver agree without storing verification receipts',async()=>{
 const f=await serverFixture(),manager=getWebhookManager(f.store,f.hub,f.at,f.auth);const created=manager.createIncoming(root,{name:'Synthetic receiver',provider:'standard',enabled:true}) as any;
 await verifyStandardWebhookCallback({subscriptionId:'synthetic-verification',url:new URL(created.webhook.path,f.http.url).href,secret:created.signingSecret,allowPrivate:true});
 expect(manager.receipts(root,created.webhook.id,25,0)).toHaveLength(0);expect(f.store.describeTable(created.webhook.table_name).rowCount).toBe(0);
});
it('EGM-18 Worker discovery omits unavailable adapters and rejects webhook automations before persistence',async()=>{
 const f=fixture(),hub=new EventHub({supportsManagedWebhooks:false}),mcp=createSqliteMcpServer(f.store,hub,{runtime:'worker',airtable:f.at,authStore:f.auth});const client=new Client({name:'worker-regression',version:'1'},{versionNegotiation:{mode:'auto'}}),[a,b]=InMemoryTransport.createLinkedPair();await mcp.connect(a);await client.connect(b);cleanup.push(()=>mcp.close());cleanup.push(()=>client.close());
 expect((await client.listTools()).tools.some(tool=>/^(webhooks_|agentbase_webhooks_|vault_|chat_|agentbase_chat_)/.test(tool.name))).toBe(false);
 const at=new AirtableEngine(f.store,hub);cleanup.push(()=>at.dispose());at.createTable({slug:'notes',fields:[{name:'name',type:'text'}]});expect(()=>at.automations.createAutomation({baseId:'default',name:'No adapter',trigger:{table:'notes',operations:['create']},actions:[{type:'webhook',url:'https://receiver.example.test/hook'}]})).toThrow(/Node/);expect(at.automations.listAutomations()).toHaveLength(0);
});
it('EGM-19 a stalled synthetic REST consumer has a bounded queue and stops accepting more frames',async()=>{
 const f=fixture(),response=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?table=items&heartbeatMs=0'),{store:f.store,hub:f.hub,airtable:f.at,principal:root}),reader=response.body!.getReader();cleanup.push(()=>reader.cancel());await reader.read();
 const large='x'.repeat(1024*1024);for(let i=0;i<12;i++)f.store.createRecord('items',{name:large});let frames=0;while(!(await reader.read()).done)frames++;expect(frames).toBeGreaterThan(0);expect(frames).toBeLessThan(12);
});
it('EGM-20 a volatile alert bypasses failed persistence without suppressing the next durable event',async()=>{
 const f=fixture();let received:any;const receiver=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);received=JSON.parse(Buffer.concat(chunks).toString());res.writeHead(204);res.end();});await new Promise<void>(resolve=>receiver.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>(resolve=>{receiver.closeAllConnections();receiver.close(()=>resolve());}));
 const outbox=startWebhookOutbox(f.store,f.hub);cleanup.push(()=>outbox.close());f.store.createSubscription({table:'agentbase_alerts',webhookUrl:`http://127.0.0.1:${(receiver.address() as any).port}/hook`});
 f.store.getDriver().exec("CREATE TRIGGER synthetic_alert_failure BEFORE INSERT ON agentbase_alerts BEGIN SELECT RAISE(ABORT,'synthetic full'); END");
 const before=f.store.getLatestSeq();f.store.publishTrashAlert({id:'synthetic-incident',code:'disk_pressure',severity:'critical',operation:'test',kind:'record',rows:1,bytes:1,durationMs:0,timestamp:new Date().toISOString(),test:true});
 await vi.waitFor(()=>expect(received?.event?.volatile).toBe(true));expect(outbox.list()).toHaveLength(0);const row=f.store.createRecord('items',{name:'after alert'});expect(row.event.seq).toBe(before+1);
});

it('EGM-15 scoped scan continuations survive replacement subscriptions with identical filters',()=>{
 const f=fixture(),made=f.auth.createUser({name:'scoped_cursor',role:'custom',permissions:{actions:['read','events'],allowedTables:['items']}}),p=f.auth.authenticateToken(made.token)!;
 const before=f.store.createSubscription({table:'items',ownerId:p.id});const cursor=f.store.encodeEventCursor(f.store.getLatestSeq(),{principal:p,subscriptionId:before.id});expect(cursor.startsWith('scan1.')).toBe(true);f.store.deleteSubscription(before.id);const next=f.store.createSubscription({table:'items',ownerId:p.id});
 expect(()=>f.store.pollEvents({principal:p,subscriptionId:next.id,cursor})).not.toThrow();expect(()=>f.store.pollEvents({principal:p,table:'different',cursor})).toThrow(/Cursor/);
});

it('EGM-02 registration rechecks its own credential after a synthetic callback wait',async()=>{
 const f=await serverFixture(),made=f.auth.createUser({name:'registration_owner',role:'read_write'});let verified=false;
 const receiver=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const payload=JSON.parse(Buffer.concat(chunks).toString());verified=true;f.auth.rotateUserToken(made.user.id);res.setHeader('content-type','application/json');res.end(JSON.stringify({challenge:payload.challenge}));});
 await new Promise<void>(resolve=>receiver.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>(resolve=>{receiver.closeAllConnections();receiver.close(()=>resolve());}));
 const response=await fetch(f.http.mcpUrl,{method:'POST',headers:{authorization:'Bearer '+made.token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'events/subscribe'},body:JSON.stringify({jsonrpc:'2.0',id:8,method:'events/subscribe',params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'egm',version:'1'}},name:'sqlite.record.changed',arguments:{table:'items'},delivery:{mode:'webhook',url:'http://127.0.0.1:'+String((receiver.address() as any).port)+'/hook',secret:'whsec_'+randomBytes(32).toString('base64')}}})});
 expect(verified).toBe(true);expect((await response.json() as any).error).toBeTruthy();expect(f.store.listSubscriptions()).toHaveLength(0);
});
it('EGM-03 queued HTMX notices stop when the referenced saved-view filter changes',async()=>{
 const f=fixture();f.at.createTable({slug:'rich_items',fields:[{name:'name',type:'text'}]});const view=f.at.createView({baseId:'default',tableSlug:'rich_items',name:'Visible',filters:[{column:'name',operator:'eq',value:'visible'}]});const uiStore=new UiStore(f.store.getDriver());
 uiStore.createPage({slug:'scoped-view',type:'table',title:'Scoped',baseId:'default',table:'rich_items',viewId:view.id,accessMode:'public_read',liveSse:true});
 const response=await handleUiRequest(new Request('http://localhost/app/scoped-view/events?heartbeatMs=0'),{store:f.store,airtable:f.at,hub:f.hub,authStore:f.auth,uiStore,principal:null});const reader=response!.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));await reader.read();f.at.createRecord('default','rich_items',{name:'visible'});f.at.updateView(view.id,{filters:[{column:'name',operator:'eq',value:'hidden'}]});await expect(reader.read()).rejects.toThrow();
});
it('EGM-18 event discovery describes only supported delivery modes',async()=>{
 const f=fixture(),hub=new EventHub({supportsManagedWebhooks:false});const http=await startHttpServer({store:f.store,hub,airtable:f.at,authStore:f.auth,host:'127.0.0.1',port:0,apiToken:'synthetic-profile-token'});cleanup.push(()=>http.close());const response=await fetch(http.mcpUrl,{method:'POST',headers:{authorization:'Bearer synthetic-profile-token','content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'events/list'},body:JSON.stringify({jsonrpc:'2.0',id:9,method:'events/list',params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'egm',version:'1'}}}})});const body=await response.json() as any;expect(body.result.events.every((event:any)=>!event.delivery.includes('webhook')&&!event.supportedModes.includes('webhook'))).toBe(true);
});

it('EGM-05 event feed enforces per-table events and scoped presentation omits global sequences',async()=>{
 const f=await serverFixture();f.store.createTable('hidden',[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT'}]);const made=f.auth.createUser({name:'public_feed_user',role:'custom',permissions:{actions:['read','events'],allowedTables:['items','hidden'],tableRules:[{table:'hidden',actions:['read']}]}});const client=new Client({name:'scoped-presentation',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(f.http.mcpUrl),{requestInit:{headers:{authorization:'Bearer '+made.token}}}));cleanup.push(()=>client.close());
 const health=await(await fetch(f.http.url+'/health',{headers:{authorization:'Bearer '+made.token}})).json();expect(health.latestEventSeq).toBeUndefined();expect(health.tables).toBeUndefined();
 const sub=(await client.callTool({name:'events_subscribe',arguments:{table:'items'}})).structuredContent as any;expect(sub.cursor).toMatch(/^scan1\./);expect(sub.subscription.lastSeq).toBeUndefined();f.store.createRecord('items',{name:'visible'});f.store.createRecord('hidden',{name:'not-visible'});
 const polled=(await client.callTool({name:'events_poll',arguments:{subscriptionId:sub.subscription.id,cursor:sub.cursor}})).structuredContent as any;expect(polled.events).toHaveLength(1);expect(polled.events[0].seq).toBeUndefined();expect(polled.occurrences[0].cursor).toMatch(/^scan1\./);
 const response=await client.readResource({uri:'sqlite://events/feed'});const feed=JSON.parse((response.contents[0] as any).text);expect(feed.latestSeq).toBeUndefined();expect(feed.events.map((e:any)=>e.table)).toEqual(['items']);expect(feed.events[0].seq).toBeUndefined();
});

it('EGM-15 restricted creation responses use scoped cursors and open streams close on scope narrowing',async()=>{
 const f=await serverFixture(),made=f.auth.createUser({name:'scoped_writer',role:'custom',permissions:{actions:['create','read','events'],allowedTables:['items']}});const client=new Client({name:'scoped-create',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(f.http.mcpUrl),{requestInit:{headers:{authorization:'Bearer '+made.token}}}));cleanup.push(()=>client.close());
 const created=(await client.callTool({name:'sqlite_create_record',arguments:{table:'items',data:{name:'synthetic-one'}}})).structuredContent as any;expect(created.seq).toBeUndefined();expect(created.cursor).toMatch(/^scan1\./);
 const response=await fetch(f.http.url+'/api/v1/tables/items/records',{method:'POST',headers:{authorization:'Bearer '+made.token,'content-type':'application/json'},body:JSON.stringify({data:{name:'synthetic-two'}})});expect(response.status).toBe(201);const body=await response.json();expect(body.seq).toBeUndefined();expect(body.cursor).toMatch(/^scan1\./);
 const global=f.auth.createUser({name:'narrowing_stream',role:'read_write'}),p=f.auth.authenticateToken(global.token)!;const stream=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?table=items&heartbeatMs=0'),{store:f.store,hub:f.hub,airtable:f.at,principal:p});const reader=stream.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));await reader.read();f.store.createRecord('items',{name:'queued-before-scope-change'});f.auth.updateUser(p.id,{role:'custom',permissions:{actions:['read','events'],allowedTables:['items']}});await expect(reader.read()).rejects.toThrow();
});

it('EGM-03 and EGM-15 pending REST bodies abort when the original scope changes',async()=>{
 const f=fixture(),made=f.auth.createUser({name:'pending_body_scope',role:'read_write'}),p=f.auth.authenticateToken(made.token)!;let bodyController!:ReadableStreamDefaultController<Uint8Array>;
 const body=new ReadableStream<Uint8Array>({start(controller){bodyController=controller;}});const pending=handleRestApiRequest(new Request('http://localhost/api/v1/tables/items/records',{method:'POST',headers:{'content-type':'application/json'},body,duplex:'half'} as any),{store:f.store,hub:f.hub,airtable:f.at,principal:p});
 f.auth.updateUser(p.id,{role:'custom',permissions:{actions:['create','read','events'],allowedTables:['items']}});bodyController.enqueue(new TextEncoder().encode(JSON.stringify({data:{name:'must-not-commit'}})));bodyController.close();const response=await pending;expect(response.status).toBe(401);expect(f.store.readRecords('items').total).toBe(0);
});

it('EGM-03 REST entry rejects a scope captured before the Node bridge buffered a DELETE body',async()=>{
 const f=fixture(),made=f.auth.createUser({name:'stale_bridge_delete',role:'read_write'}),p=f.auth.authenticateToken(made.token)!;const row=f.store.createRecord('items',{name:'Keep'}).row;f.auth.updateUser(p.id,{role:'custom',permissions:{actions:['read','delete','events'],allowedTables:['items']}});
 const response=await handleRestApiRequest(new Request('http://localhost/api/v1/tables/items/records/'+row.id,{method:'DELETE'}),{store:f.store,hub:f.hub,airtable:f.at,principal:p});expect(response.status).toBe(401);expect(f.store.getRecord('items',row.id as number)?.name).toBe('Keep');
});

it('EGM-03 real Node DELETE revalidates a rotated synthetic credential after buffering its body',async()=>{
 const f=await serverFixture(),made=f.auth.createUser({name:'node_bridge_rotation',role:'read_write'}),row=f.store.createRecord('items',{name:'Keep'}).row;let captured!:()=>void;const authenticated=new Promise<void>(resolve=>{captured=resolve;});const original=f.auth.authenticateToken.bind(f.auth),spy=vi.spyOn(f.auth,'authenticateToken').mockImplementation(token=>{const p=original(token);if(token===made.token)captured();return p;});cleanup.push(()=>spy.mockRestore());
 let req!:ReturnType<typeof httpRequest>;const response=new Promise<{status:number;body:string}>((resolve,reject)=>{req=httpRequest(f.http.url+'/api/v1/tables/items/records/'+row.id,{method:'DELETE',headers:{authorization:'Bearer '+made.token,'content-length':'2','content-type':'application/json'}},res=>{let body='';res.on('data',chunk=>{body+=chunk;});res.on('end',()=>resolve({status:res.statusCode!,body}));});req.on('error',reject);req.flushHeaders();});
 await authenticated;f.auth.rotateUserToken(made.user.id);req.end('{}');expect((await response).status).toBe(401);expect(f.store.getRecord('items',row.id as number)?.name).toBe('Keep');
});
it('EGM-03 SEP heartbeat zero closes on a live event after synthetic credential revocation',async()=>{
 const f=await serverFixture(),made=f.auth.createUser({name:'sep_live_revocation',role:'read_write'}),controller=new AbortController();cleanup.push(()=>controller.abort());
 const response=await fetch(f.http.mcpUrl,{method:'POST',headers:{authorization:'Bearer '+made.token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'events/stream'},signal:controller.signal,body:JSON.stringify({jsonrpc:'2.0',id:24,method:'events/stream',params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'egm',version:'1'}},name:'sqlite.record.changed',arguments:{table:'items'},heartbeatMs:0}})});const reader=response.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));let content='';while(!content.includes('notifications/events/active'))content+=new TextDecoder().decode((await reader.read()).value);f.auth.rotateUserToken(made.user.id);f.store.createRecord('items',{name:'never-deliver-this'});while(true){const next=await reader.read();if(next.done)break;content+=new TextDecoder().decode(next.value);}expect(content).not.toContain('never-deliver-this');
});

it('EGM-03 empty REST heartbeat-zero stream closes on the first denied event after scope narrowing',async()=>{
 const f=fixture(),made=f.auth.createUser({name:'empty_rest_scope',role:'read_write'}),p=f.auth.authenticateToken(made.token)!;const response=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?table=items&heartbeatMs=0'),{store:f.store,hub:f.hub,airtable:f.at,principal:p}),reader=response.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));await reader.read();f.auth.updateUser(p.id,{role:'custom',permissions:{actions:['read','events'],allowedTables:['elsewhere']}});f.store.createRecord('items',{name:'Do not deliver'});await expect(reader.read()).rejects.toThrow();
});
it('EGM-03 empty HTMX heartbeat-zero stream closes before filtering a denied live event',async()=>{
 const f=fixture(),made=f.auth.createUser({name:'empty_htmx_scope',role:'read_write'}),p=f.auth.authenticateToken(made.token)!;f.at.createTable({slug:'rich_scope',fields:[{name:'name',type:'text'}]});const uiStore=new UiStore(f.store.getDriver());uiStore.createPage({slug:'empty-scope',type:'table',title:'Scope',baseId:'default',table:'rich_scope',accessMode:'authenticated',liveSse:true});const response=await handleUiRequest(new Request('http://localhost/app/empty-scope/events?heartbeatMs=0'),{store:f.store,airtable:f.at,hub:f.hub,authStore:f.auth,uiStore,principal:p}),reader=response!.body!.getReader();cleanup.push(()=>reader.cancel().catch(()=>{}));await reader.read();f.auth.updateUser(p.id,{role:'custom',permissions:{actions:['read','events'],allowedTables:['elsewhere']}});f.at.createRecord('default','rich_scope',{name:'Do not deliver'});await expect(reader.read()).rejects.toThrow();
});
