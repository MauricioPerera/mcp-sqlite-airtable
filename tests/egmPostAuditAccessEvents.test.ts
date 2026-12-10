import {createServer} from 'node:http';
import {deliverWebhook} from '../src/events/webhookDispatcher.js';
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AuthStore} from '../src/auth/authStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {WebhookManager} from '../src/events/webhookManager.js';
import {startWebhookOutbox} from '../src/events/webhookOutbox.js';
import {attachEventsExtension} from '../src/mcp/eventsExtension.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {decodeCursor,encodeCursor} from '../src/types.js';
import {toEventOccurrence} from '../src/events/filterEngine.js';
vi.mock('../src/events/webhookDispatcher.js',async()=>({...await vi.importActual<any>('../src/events/webhookDispatcher.js'),verifyStandardWebhookCallback:vi.fn(async()=>{})}));
const cleanup:Array<()=>unknown>=[];afterEach(async()=>{vi.restoreAllMocks();for(const close of cleanup.splice(0).reverse())await close();});
function fixture(){const store=new SqliteStore(':memory:'),hub=new EventHub(),auth=new AuthStore(store.getDriver());store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);cleanup.push(()=>store.close());return{store,hub,auth};}
it('EGM-N01 never issues a principal when the credential row changed during asynchronous verification',async()=>{
 const {store,auth}=fixture();const made=auth.createUser({name:'fixture-login',role:'read_write',password:'Fixture-only-password-123!'});const original=store.getDriver().get<any>('SELECT * FROM _mcp_users WHERE id=?',made.user.id)!;
 const pending=auth.authenticatePasswordAsync('fixture-login','Fixture-only-password-123!');const driver=store.getDriver(),get=driver.get.bind(driver);
 vi.spyOn(driver,'get').mockImplementation(((sql:string,...params:any[])=>sql.includes('FROM "_mcp_users" WHERE "id" = ?')?{...original,password_hash:'fixture-new-generation'}:get(sql,...params)) as any);
 expect(await pending).toBeNull();
});
it('EGM-N07 cross-owner observation cannot acknowledge, while owner and root acknowledgements remain supported',()=>{
 const {store,auth}=fixture();const one=auth.createUser({name:'fixture-one',role:'read_write'}),two=auth.createUser({name:'fixture-two',role:'read_write'}),owner=auth.authenticateToken(one.token)!,observer=auth.authenticateToken(two.token)!;
 const sub=store.createSubscription({ownerId:owner.id,table:'items'});store.createRecord('items',{name:'pending'});
 expect(()=>store.pollEvents({principal:observer,subscriptionId:sub.id})).toThrow(/propietario/);expect(store.getSubscription(sub.id)!.lastSeq).toBe(0);
 expect(store.pollEvents({principal:observer,subscriptionId:sub.id,ack:false}).events).toHaveLength(1);expect(store.getSubscription(sub.id)!.lastSeq).toBe(0);
 expect(store.pollEvents({principal:owner,subscriptionId:sub.id}).events).toHaveLength(1);expect(store.getSubscription(sub.id)!.lastSeq).toBe(1);
 store.createRecord('items',{name:'root ack'});store.pollEvents({principal:root,subscriptionId:sub.id});expect(store.getSubscription(sub.id)!.lastSeq).toBe(2);
});
function handlers(store:SqliteStore,hub:EventHub){const map=new Map<string,(args:any)=>any>();attachEventsExtension({server:{registerCapabilities(){},setRequestHandler(name:string,schema:any,fn:any){map.set(name,args=>fn(schema.params.parse(args),{}));}}} as any,store,hub,()=>root);return map;}
const delivery={mode:'webhook',url:'https://receiver.example.test/fixture',secret:'whsec_'+Buffer.alloc(32,7).toString('base64')};
it('EGM-N08 subscribe atomically replays retained historical jobs once and returns the requested boundary',async()=>{
 const {store,hub}=fixture();store.createRecord('items',{name:'seen'});const cursor=encodeCursor(store.getLatestSeq());const expected=[store.createRecord('items',{name:'missed2'}).event.eventId,store.createRecord('items',{name:'missed3'}).event.eventId];
 const outbox=startWebhookOutbox(store,hub,{deliver:async()=>true});cleanup.push(()=>outbox.close());const api=handlers(store,hub),args={name:'sqlite.record.changed',arguments:{table:'items'},delivery,cursor};
 const first=await api.get('events/subscribe')!(args);expect(decodeCursor(first.cursor)).toBe(1);expect(first.truncated).toBe(false);expect(outbox.list().map(job=>job.event_id).sort()).toEqual(expected.sort());
 const again=await api.get('events/subscribe')!(args);expect(again.id).toBe(first.id);expect(outbox.list()).toHaveLength(2);expect(outbox.list()[0]).not.toHaveProperty('event_seq');
});
it('EGM-N08 rejects invalid/future cursors without creating subscriptions and explicitly flags pruned history',async()=>{
 const {store,hub}=fixture();for(let i=1;i<=3;i++)store.createRecord('items',{name:String(i)});const outbox=startWebhookOutbox(store,hub,{deliver:async()=>true});cleanup.push(()=>outbox.close());const api=handlers(store,hub),args={name:'sqlite.record.changed',arguments:{table:'items'},delivery};
 for(const cursor of ['invalid',encodeCursor(999)])await expect(api.get('events/subscribe')!({...args,cursor})).rejects.toThrow();expect(store.listSubscriptions()).toHaveLength(0);
 store.getDriver().run('DELETE FROM _mcp_events WHERE seq<3');const result=await api.get('events/subscribe')!({...args,cursor:encodeCursor(0)});expect(result.truncated).toBe(true);expect(decodeCursor(result.cursor)).toBe(2);expect(outbox.list()).toHaveLength(1);
});
it('EGM-N08 replay failure rolls subscription and all queued history back together',async()=>{
 const {store,hub}=fixture();store.createRecord('items',{name:'missed'});const outbox=startWebhookOutbox(store,hub,{deliver:async()=>true});cleanup.push(()=>outbox.close());store.getDriver().exec("CREATE TRIGGER fixture_reject_replay BEFORE INSERT ON _mcp_webhook_outbox BEGIN SELECT RAISE(ABORT,'fixture replay failure'); END");
 await expect(handlers(store,hub).get('events/subscribe')!({name:'sqlite.record.changed',arguments:{table:'items'},delivery,cursor:encodeCursor(0)})).rejects.toThrow(/fixture replay/);expect(store.listSubscriptions()).toHaveLength(0);expect(outbox.list()).toHaveLength(0);
});
it('EGM-N08 a later delivery cursor never skips an older queued delivery',()=>{
 const {store,hub}=fixture(),outbox=startWebhookOutbox(store,hub,{deliver:async()=>true});cleanup.push(()=>outbox.close());const sub=store.createSubscription({table:'items',webhookUrl:delivery.url,webhookSecret:delivery.secret});const one=store.createRecord('items',{name:'first'}).event,two=store.createRecord('items',{name:'second'}).event;
 expect(store.decodeEventCursor(store.presentWebhookOccurrence(sub,toEventOccurrence(two)).cursor,{principal:root,subscriptionId:sub.id})).toBe(0);store.getDriver().run("UPDATE _mcp_webhook_outbox SET state='delivered' WHERE event_id=?",one.eventId);expect(store.decodeEventCursor(store.presentWebhookOccurrence(sub,toEventOccurrence(two)).cursor,{principal:root,subscriptionId:sub.id})).toBe(2);
});
it('EGM-N08 volatile alerts advertise no replay cursor',async()=>{
 const {store,hub}=fixture();const result=await handlers(store,hub).get('events/subscribe')!({name:'sqlite.record.changed',arguments:{table:'agentbase_alerts'},delivery:{mode:'resource'},cursor:encodeCursor(0)});expect(result.cursor).toBeNull();
});

it('EGM-N08 synthetic sequence zero never masks an older real failed delivery',async()=>{
 const {store,hub}=fixture(),outbox=startWebhookOutbox(store,hub,{deliver:async()=>false});cleanup.push(()=>outbox.close());const sub=store.createSubscription({table:'items',webhookUrl:delivery.url,webhookSecret:delivery.secret});const first=store.createRecord('items',{name:'earlier pending'}).event,later=store.createRecord('items',{name:'later'}).event;
 const synthetic={...toEventOccurrence(first),eventId:'fixture-synthetic',cursor:''};await outbox.sendNow(sub,synthetic);store.getDriver().run("UPDATE _mcp_webhook_outbox SET state='failed' WHERE event_id=?",synthetic.eventId);
 expect(store.getDriver().get<{seq:number}>('SELECT event_seq seq FROM _mcp_webhook_outbox WHERE event_id=?',synthetic.eventId)!.seq).toBe(0);expect(store.decodeEventCursor(store.presentWebhookOccurrence(sub,toEventOccurrence(later)).cursor,{principal:root,subscriptionId:sub.id})).toBe(0);
});

it('EGM-N08 retry wire bytes survive a changing watermark and process restart without exposing internal payloads',async()=>{
 const folder=mkdtempSync(join(tmpdir(),'egm-wire-')),file=join(folder,'test.sqlite'),bodies=new Map<string,string[]>();let store=new SqliteStore(file),hub=new EventHub();const deliver=async(_sub:any,occurrence:any)=>{const values=bodies.get(occurrence.eventId)??[];values.push(JSON.stringify(occurrence));bodies.set(occurrence.eventId,values);return false;};let outbox=startWebhookOutbox(store,hub,{deliver,delaysMs:[60000]});cleanup.push(async()=>{await outbox.close();store.close();rmSync(folder,{recursive:true,force:true});});
 store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT'}]);const sub=store.createSubscription({table:'items',webhookUrl:delivery.url,webhookSecret:delivery.secret});const one=store.createRecord('items',{id:1,name:'one'}).event,two=store.createRecord('items',{id:2,name:'two'}).event;await new Promise(resolve=>setImmediate(resolve));const first=bodies.get(two.eventId)![0];expect(store.decodeEventCursor(JSON.parse(first).cursor,{principal:root,subscriptionId:sub.id})).toBe(0);
 const job=outbox.list().find(job=>job.event_id===two.eventId)!;expect(job).not.toHaveProperty('wire_occurrence_json');expect(job).not.toHaveProperty('event_seq');store.getDriver().run("UPDATE _mcp_webhook_outbox SET state='delivered' WHERE event_id=?",one.eventId);await outbox.close();store.close();
 store=new SqliteStore(file);hub=new EventHub();outbox=startWebhookOutbox(store,hub,{deliver,delaysMs:[60000]});outbox.retry(String(job.id));await new Promise(resolve=>setImmediate(resolve));expect(bodies.get(two.eventId)).toEqual([first,first]);expect(store.getDriver().get<{wire:string}>('SELECT wire_occurrence_json wire FROM _mcp_webhook_outbox WHERE id=?',String(job.id))!.wire).toBe(first);
});

it('EGM-N08 migration retains attempted legacy deliveries without silently changing their wire body',async()=>{
 const {store,hub}=fixture();let calls=0;let box=startWebhookOutbox(store,hub,{deliver:async()=>{calls++;return false;},delaysMs:[60000]});
 cleanup.push(()=>box.close());const sub=store.createSubscription({table:'items',webhookUrl:'https://fixture.example/events',webhookSecret:'whsec_fixture',ownerId:'root'});store.createRecord('items',{id:1,name:'legacy fixture'});await new Promise(resolve=>setImmediate(resolve));await box.close();
 const db=store.getDriver(),job=box.list()[0],before=db.get<any>('SELECT occurrence_json,event_id,attempts FROM _mcp_webhook_outbox WHERE id=?',String(job.id))!;
 db.exec('ALTER TABLE _mcp_webhook_outbox DROP COLUMN wire_occurrence_json');db.exec('ALTER TABLE _mcp_webhook_outbox DROP COLUMN legacy_wire_unknown');db.run("UPDATE _mcp_webhook_outbox SET state='retry',due_at=0 WHERE id=?",String(job.id));
 const priorCalls=calls;box=startWebhookOutbox(store,hub,{deliver:async()=>{calls++;return true;}});box.configurationChanged();await new Promise(resolve=>setImmediate(resolve));
 expect(calls).toBe(priorCalls);expect(box.publicJob(String(job.id))).toMatchObject({state:'blocked',last_error:'legacy_payload_unknown_reconciliation_required'});expect(box.publicJob(String(job.id))).not.toHaveProperty('legacy_wire_unknown');expect(()=>box.retry(String(job.id))).toThrow(/reconciliar/);expect(db.get('SELECT occurrence_json,event_id,attempts FROM _mcp_webhook_outbox WHERE id=?',String(job.id))).toEqual(before);expect(store.getSubscription(sub.id)).not.toBeNull();db.run("UPDATE _mcp_webhook_outbox SET state='failed' WHERE id=?",String(job.id));box.configurationChanged();expect(box.list(sub.id,'blocked')).toHaveLength(1);expect(box.list(sub.id,'failed')).toHaveLength(0);const manager=new WebhookManager(store,hub);expect(manager.deliveries(root,sub.id,'blocked').total).toBe(1);expect(manager.deliveries(root,sub.id,'failed').total).toBe(0);
});

it.each(['hmac','standard'])('EGM-N08 verified legacy reconciliation stores only the occurrence and preserves actual HTTP bytes (%s)',async(format)=>{
 const {store,hub}=fixture();let received='';const server=createServer(async(req,res)=>{for await(const chunk of req)received+=chunk;res.writeHead(204);res.end();});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>(resolve=>server.close(()=>resolve())));const address=server.address() as {port:number},url=`http://127.0.0.1:${address.port}/fixture`;let box=startWebhookOutbox(store,hub,{deliver:async()=>{throw Error('Must block legacy fixture')}});cleanup.push(()=>box.close());const sub=store.createSubscription({table:'items',ownerId:'root',webhookUrl:url,webhookSecret:format==='hmac'?'fixture-hmac-secret':'whsec_'+Buffer.alloc(32,7).toString('base64')});const event=store.createRecord('items',{id:1,name:'benign legacy fixture'}).event;await box.close();const occurrence=toEventOccurrence(event),originalBody=JSON.stringify(format==='hmac'?{subscriptionId:sub.id,event:occurrence}:{eventId:occurrence.eventId,name:occurrence.name,timestamp:occurrence.timestamp,data:occurrence.data,cursor:occurrence.cursor}),db=store.getDriver(),job=box.list(sub.id)[0];
 db.run("UPDATE _mcp_webhook_outbox SET state='retry',attempts=1,due_at=0 WHERE id=?",String(job.id));db.exec('ALTER TABLE _mcp_webhook_outbox DROP COLUMN wire_occurrence_json');db.exec('ALTER TABLE _mcp_webhook_outbox DROP COLUMN legacy_wire_unknown');box=startWebhookOutbox(store,hub,{deliver:(current,wire)=>deliverWebhook(current,wire,{allowPrivate:true}),delaysMs:[60000]});await new Promise(resolve=>setImmediate(resolve));expect(received).toBe('');expect(()=>box.retry(String(job.id))).toThrow(/reconciliar/);
 const parsed=JSON.parse(originalBody),recovered=format==='hmac'?parsed.event:parsed;expect(recovered.eventId).toBe(event.eventId);expect(recovered.timestamp).toBe(event.timestamp);db.transaction(()=>db.run('UPDATE _mcp_webhook_outbox SET wire_occurrence_json=?,legacy_wire_unknown=0 WHERE id=?',JSON.stringify(recovered),String(job.id)));box.retry(String(job.id));const start=Date.now();while(box.publicJob(String(job.id)).state==='inflight'||box.publicJob(String(job.id)).state==='retry'){if(Date.now()-start>3000)throw Error('Fixture delivery timed out');await new Promise(resolve=>setTimeout(resolve,10));}expect(received).toBe(originalBody);expect(box.publicJob(String(job.id)).state).toBe('delivered');
});
