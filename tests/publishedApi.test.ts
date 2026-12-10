import {afterEach,describe,it,expect} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {AuthStore} from '../src/auth/authStore.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {getApiPublications,ApiPublicationSchema,ApiKeyInputSchema} from '../src/api/publications.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function fixture(){
 const hub=new EventHub();const store=new SqliteStore(':memory:',e=>hub.publishDbEvent(e,store.listSubscriptions()));const at=new AirtableEngine(store,hub),auth=new AuthStore(store.getDriver());cleanup.push(()=>{at.dispose();store.close();});
 at.createBase('apiqa','API QA');at.createTable({baseId:'apiqa',slug:'products',fields:[{name:'name',type:'text'},{name:'price',type:'number'},{name:'published',type:'checkbox'},{name:'internal_cost',type:'number'}]});at.createRecord('apiqa','products',{name:'Visible',price:10,published:true,internal_cost:999});at.createRecord('apiqa','products',{name:'Draft',price:20,published:false,internal_cost:888});
 const manager=getApiPublications(store,at,hub,auth);
 const config=ApiPublicationSchema.parse({slug:'catalog',title:'Catalog',allowedOrigins:['https://site.example'],resources:[{name:'products',baseId:'apiqa',table:'products',readFields:['name','price','published'],writeFields:['name','price','published'],operations:['read','create','update','delete','events'],filters:[{column:'published',operator:'eq',value:true}],maxPageSize:10}]});
 const publication=manager.save(root,config);const identity=auth.createUser({name:'api-client',role:'custom',permissions:{actions:['read','create','update','events'],allowedBases:['apiqa'],allowedTables:['products']}});
 const issued=manager.issueKey(root,ApiKeyInputSchema.parse({publicationId:publication.id,userId:identity.user.id,name:'Site key',scopes:[{resource:'products',operations:['read','update','events']}],expiresAt:new Date(Date.now()+3600000).toISOString()}));
 const server=await startHttpServer({store,airtable:at,hub,authStore:auth,host:'127.0.0.1',port:0,apiToken:'private-root-test-token'});cleanup.push(()=>server.close());
 const request=(path='/products',options:RequestInit={},token:string|undefined=issued.secret)=>fetch(server.url+'/api/published/catalog'+path,{...options,headers:{...(token?{authorization:'Bearer '+token}:{}),...options.headers}});
 return{store,at,auth,hub,manager,config,publication,identity,issued,server,request};
}
describe('Published API contracts, authentication and website consumption',()=>{
 it('generates a field-specific OpenAPI and exposes only selected fields and visible rows',async()=>{
  const {request,at}=await fixture();const r=await request('/products?limit=100&sort=-price');expect(r.status).toBe(200);const body=await r.json();expect(body.limit).toBe(10);expect(body.rows).toEqual([{id:1,name:'Visible',price:10,published:true}]);expect(body.total).toBe(1);
  expect((await request('/products/2')).status).toBe(404);expect((await request('/products?fields=internal_cost')).status).toBe(400);expect((await request('/products?filter=internal_cost:eq:999')).status).toBe(400);
  const spec=await(await request('/openapi.json')).json();expect(spec.openapi).toBe('3.1.0');expect(spec.paths['/products/{id}'].patch).toBeDefined();expect(JSON.stringify(spec)).not.toContain('internal_cost');expect(spec.components.schemas.products.properties.price.type).toContain('number');
  at.addField('apiqa','products',{name:'new_private_field',type:'text'});expect(JSON.stringify(await(await request()).json())).not.toContain('new_private_field');
 });
 it('restricts API keys to the API path, resource, operations and current RBAC identity',async()=>{
  const {request,server,issued,manager,config,identity,auth}=await fixture();
  expect((await request('/products',{},'')).status).toBe(401);expect((await request('/products',{},'invalid')).status).toBe(401);
  expect((await fetch(server.url+'/api/v1/bases/apiqa/tables/products/records',{headers:{authorization:'Bearer '+issued.secret}})).status).toBe(401);
  expect((await fetch(server.url+'/mcp',{method:'POST',headers:{authorization:'Bearer '+issued.secret,'content-type':'application/json'},body:'{}'})).status).toBe(401);
  expect((await request('/products',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'No',published:true})})).status).toBe(403);
  const other=manager.save(root,{...config,slug:'another'});expect((await fetch(server.url+'/api/published/'+other.slug+'/products',{headers:{authorization:'Bearer '+issued.secret}})).status).toBe(403);
  auth.updateUser(identity.user.id,{enabled:false});expect((await request()).status).toBe(401);
 });
 it('keeps writes within writable fields and fixed row filters, rolling back an invisible update',async()=>{
  const {request,at}=await fixture();const patch=(data:unknown)=>request('/products/1',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
  expect((await patch({price:0})).status).toBe(200);expect(at.getRecord('apiqa','products',1)?.price).toBe(0);
  expect((await patch({internal_cost:1})).status).toBe(400);expect((await patch({published:false})).status).toBe(403);expect(at.getRecord('apiqa','products',1)).toMatchObject({published:true,price:0,internal_cost:999});
  expect((await request('/products/2',{method:'PATCH',headers:{'content-type':'application/json'},body:'{"price":1}'})).status).toBe(404);
 });
 it('permits only explicit public reads and exact CORS origins, independently of global API CORS',async()=>{
  const {manager,config,server}=await fixture();const pub=manager.save(root,{...config,slug:'public',authMode:'public_read',resources:config.resources.map(r=>({...r,writeFields:[],operations:['read','events']}))});
  const url=server.url+'/api/published/public/products';const r=await fetch(url,{headers:{origin:'https://site.example'}});expect(r.status).toBe(200);expect(r.headers.get('access-control-allow-origin')).toBe('https://site.example');expect(JSON.stringify(await r.json())).not.toContain('internal_cost');
  expect((await fetch(url,{headers:{origin:'https://evil.example'}})).status).toBe(403);
  const preflight=await fetch(url,{method:'OPTIONS',headers:{origin:'https://site.example','access-control-request-method':'GET'}});expect(preflight.status).toBe(204);
  expect((await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status).toBe(405);
  expect(()=>manager.save(root,{...config,slug:'unsafe',authMode:'public_read'})).toThrow(/pública/);
  expect((await fetch(server.url+'/api/v1/bases',{headers:{origin:'https://site.example'}})).status).toBe(403);
 });
 it('revokes, expires, pauses and restores access without deleting data or exposing key hashes',async()=>{
  const {request,manager,publication,issued,store,at}=await fixture();expect(JSON.stringify(manager.keys(root,publication.id))).not.toContain(issued.secret);expect(JSON.stringify(manager.keys(root,publication.id))).not.toContain('token_hash');
  manager.configure(root,publication.id,publication.revision,'archive');expect((await request()).status).toBe(503);const restored=manager.configure(root,publication.id,manager.get(publication.id).revision,'restore');expect(restored.enabled).toBe(false);
  manager.configure(root,publication.id,restored.revision,'resume');expect((await request()).status).toBe(200);
  store.getDriver().run('UPDATE _mcp_api_keys SET expires_at=? WHERE id=?','2000-01-01T00:00:00.000Z',issued.key.id);expect((await request()).status).toBe(401);manager.revokeKey(root,String(issued.key.id));expect(at.readRecords('apiqa','products').total).toBe(2);
 });
 it('delivers projected SSE events without polling and closes the stream on key revocation',async()=>{
  const {request,at,manager,issued}=await fixture();const controller=new AbortController();cleanup.push(()=>controller.abort());const response=await request('/products/stream',{signal:controller.signal});expect(response.status).toBe(200);const reader=response.body!.getReader();cleanup.push(()=>reader.cancel());const first=new TextDecoder().decode((await reader.read()).value);expect(first).toContain('event: ready');
  const received=reader.read();at.updateRecord('apiqa','products',1,{name:'PUSH_MARKER',price:0});const frame=new TextDecoder().decode((await received).value);expect(frame).toContain('event: record');expect(frame).toContain('PUSH_MARKER');expect(frame).not.toContain('internal_cost');
  manager.revokeKey(root,String(issued.key.id));expect((await reader.read()).done).toBe(true);
 });
 it('lets Dot probe actual HTTP with its own identity, keeps issued values only in UI metadata and exposes the panel resource',async()=>{
  const {server,publication,identity}=await fixture();const client=new Client({name:'api-test',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl),{requestInit:{headers:{Authorization:'Bearer private-root-test-token'}}}));cleanup.push(()=>client.close());
  const probe=await client.callTool({name:'agentbase_api_probe',arguments:{id:publication.id,resource:'products'}});expect(probe.isError).not.toBe(true);expect(probe.structuredContent).toMatchObject({transport:'http',authenticated:true,status:200});expect(JSON.stringify(probe)).not.toContain('private-root-test-token');
  const anonymous=await client.callTool({name:'agentbase_api_probe',arguments:{id:publication.id,resource:'products',anonymous:true}});expect(anonymous.structuredContent).toMatchObject({status:401});
  const created=await client.callTool({name:'agentbase_api_key_create',arguments:{publicationId:publication.id,name:'UI only',userId:identity.user.id,scopes:[{resource:'products',operations:['read']}],expiresAt:new Date(Date.now()+3600000).toISOString()}});expect(created.isError).not.toBe(true);const secret=created._meta?.issuedApiKey;expect(typeof secret).toBe('string');expect(JSON.stringify(created.structuredContent)).not.toContain(secret);expect(JSON.stringify(created.content)).not.toContain(secret);
  const panel=await client.readResource({uri:'ui://agentbase/api-v1.html'});expect(panel.contents[0]).toHaveProperty('text');
 });
 it('allows authorized create/delete with recovery and validates legacy SQLite resources',async()=>{
  const {manager,config,server,store,request}=await fixture();
  const created=await request('/products',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Created',price:4,published:true})},'private-root-test-token');expect(created.status).toBe(201);const row=(await created.json()).record;
  const deleted=await request('/products/'+row.id,{method:'DELETE'},'private-root-test-token');expect(deleted.status).toBe(200);expect(await deleted.json()).toMatchObject({recoverable:true});
  store.createTable('legacy_api',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'title',type:'TEXT'}]);
  manager.save(root,ApiPublicationSchema.parse({slug:'legacy',title:'Legacy',resources:[{name:'items',kind:'sqlite',table:'legacy_api',readFields:['title'],writeFields:['title'],operations:['read','create','update']}]}));
  const url=server.url+'/api/published/legacy/items',headers={authorization:'Bearer private-root-test-token','content-type':'application/json'};
  expect((await fetch(url,{method:'POST',headers,body:'{"title":7}'})).status).toBe(400);
  expect((await fetch(url,{method:'POST',headers,body:'{"title":"Legacy OK"}'})).status).toBe(201);
  expect((await(await fetch(url,{headers})).json()).rows).toEqual([{id:1,title:'Legacy OK'}]);
  expect(()=>manager.save(root,{...config,slug:'forbidden',resources:[{...config.resources[0],kind:'sqlite',table:'_mcp_users'}]})).toThrow();
 });
 it('fails closed when the publication owner or selected schema changes, without exposing source errors',async()=>{
  const {manager,config,auth,server,at,store}=await fixture();const owner=auth.createUser({name:'api-owner',role:'admin'});const p=auth.getPrincipalById(owner.user.id)!;
  const publication=manager.save(p,{...config,slug:'owned',authMode:'public_read',resources:config.resources.map(r=>({...r,operations:['read']}))});
  const url=server.url+'/api/published/owned/products';expect((await fetch(url)).status).toBe(200);auth.updateUser(owner.user.id,{enabled:false});expect((await fetch(url)).status).toBe(503);
  auth.updateUser(owner.user.id,{enabled:true});expect(()=>at.deleteField('apiqa','products','price')).toThrow(/referenciado/);expect((await fetch(url)).status).toBe(200);/* Simulate external metadata drift after verifying the public schema guard. */store.getDriver().run("DELETE FROM _mcp_fields WHERE base_id=? AND table_slug=? AND name=?",'apiqa','products','price');const unavailable=await fetch(url);expect(unavailable.status).toBe(503);expect(await unavailable.text()).not.toContain('SELECT');
 });
});

it('EGM-15 published list and stream continuations are opaque and resource scoped',async()=>{
 const f=await fixture();const result=await(await f.request()).json();expect(result.cursor.startsWith('scan1.')).toBe(true);const controller=new AbortController();const response=await f.request('/products/stream?cursor='+encodeURIComponent(result.cursor),{signal:controller.signal});expect(response.status).toBe(200);const reader=response.body!.getReader();try{const ready=new TextDecoder().decode((await reader.read()).value);expect(ready).toContain('scan1.');}finally{await reader.cancel();controller.abort();}
});
