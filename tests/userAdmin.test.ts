import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { AuthStore } from '../src/auth/authStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import { getTrash } from '../src/db/trashStore.js';
import { ROOT_ADMIN_PRINCIPAL } from '../src/auth/authTypes.js';

describe('Administración visual de personas y clientes MCP', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
  async function setup(){
    const store=new SqliteStore(':memory:');const auth=new AuthStore(store.getDriver());
    const hub=new EventHub(); const http=await startHttpServer({store,hub,authStore:auth,host:'127.0.0.1',port:0,apiToken:'root-test-secret'});
    cleanup.push(()=>store.close(),()=>http.close());
    for(const table of ['crm__contacts','crm__private'])store.createTable(table,[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);
    async function connect(token:string){const client=new Client({name:'admin-ui-test',version:'1.0.0'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));cleanup.push(()=>client.close());return client;}
    const root=await connect('root-test-secret');
    const call=async(name:string,args:Record<string,unknown>={})=>root.callTool({name,arguments:args});
    const policy={actions:['read','events'],allowedBases:['crm'],allowedTables:['contacts'],tableRules:[],allowRawSql:false};
    const input={name:'reader',identityType:'mcp_client',role:'read_only',permissions:policy,enabled:true,expiresAt:null};
    return{store,auth,http,root,connect,call,input};
  }
  it('crea un cliente, protege secretos y aplica permisos reales por MCP y REST; pausa/rotación revocan acceso',async()=>{
    const {auth,http,call,connect,input}=await setup();
    const result=await call('agentbase_users_save',input);
    expect(result.isError).not.toBe(true);
    const token=result._meta?.issuedToken as string; expect(token).toMatch(/^mcp_u_/);
    expect(JSON.stringify(result.structuredContent)+JSON.stringify(result.content)).not.toContain(token);
    const user=(result.structuredContent as any).user;expect(user.identityType).toBe('mcp_client');
    const reader=await connect(token);
    expect((await reader.callTool({name:'sqlite_read_records',arguments:{table:'crm__contacts'}})).isError).not.toBe(true);
    expect((await reader.callTool({name:'sqlite_read_records',arguments:{table:'crm__private'}})).isError).toBe(true);
    expect((await reader.callTool({name:'sqlite_create_record',arguments:{table:'crm__contacts',data:{name:'denied'}}})).isError).toBe(true);
    expect((await reader.callTool({name:'agentbase_users_panel',arguments:{}})).isError).toBe(true);
    expect((await reader.callTool({name:'agentbase_users_save',arguments:{...input,name:'escalation',role:'admin'}})).isError).toBe(true);
    expect((await fetch(`${http.url}/api/v1/tables/crm__private/records`,{headers:{Authorization:`Bearer ${token}`}})).status).toBe(403);
    const paused=await call('agentbase_users_action',{id:user.id,expectedRevision:user.revision,action:'pause'});
    expect((paused.structuredContent as any).user.enabled).toBe(false);
    expect(auth.authenticateToken(token)).toBeNull();
    expect((await fetch(`${http.url}/health`,{headers:{Authorization:`Bearer ${token}`}})).status).toBe(401);
    const resumed=await call('agentbase_users_action',{id:user.id,expectedRevision:(paused.structuredContent as any).user.revision,action:'resume'});
    const rotated=await call('agentbase_users_action',{id:user.id,expectedRevision:(resumed.structuredContent as any).user.revision,action:'rotate_token'});
    expect(auth.authenticateToken(token)).toBeNull();expect(auth.authenticateToken(rotated._meta?.issuedToken as string)?.id).toBe(user.id);
  });
  it('preserva borradores obsoletos, admite reglas denegatorias y restaura el tipo de identidad con credenciales revocadas',async()=>{
    const {auth,store,call,input}=await setup();
    const made=await call('agentbase_users_save',input);let user=(made.structuredContent as any).user;
    const saved=await call('agentbase_users_save',{...input,id:user.id,expectedRevision:user.revision,permissions:{...input.permissions,allowedTables:['*'],tableRules:[{table:'crm__private',actions:[]}]}});
    expect(saved.isError).not.toBe(true);
    const stale=await call('agentbase_users_save',{...input,id:user.id,expectedRevision:user.revision,role:'admin'});expect(stale.isError).toBe(true);
    expect((await call('agentbase_users_check_access',{user:user.id,table:'crm__private',action:'read'})).structuredContent).toMatchObject({allowed:false});
    expect((await call('agentbase_users_check_access',{user:user.id,table:'crm__contacts',action:'read'})).structuredContent).toMatchObject({allowed:true});
    user=(saved.structuredContent as any).user;
    await call('agentbase_users_action',{id:user.id,expectedRevision:user.revision,action:'trash'});
    expect(auth.getUserByNameOrId(user.id)).toBeNull();
    const trash=getTrash(store.getDriver()).list(ROOT_ADMIN_PRINCIPAL).find(i=>i.kind==='user')!;
    store.restoreFromTrash(trash.id,ROOT_ADMIN_PRINCIPAL);
    const restored=auth.getUserByNameOrId(user.id)!;expect(restored.identityType).toBe('mcp_client');expect(restored.enabled).toBe(false);expect(auth.authenticateToken(made._meta?.issuedToken as string)).toBeNull();
  });
  it('crea usuarios finales con contraseña y conserva usuarios anteriores sin reclasificarlos',async()=>{
    const {auth,store,call,input}=await setup();
    const legacy=auth.createUser({name:'previous',role:'read_only'}).user;
    // Represents a pre-migration user: no classification row exists.
    store.getDriver().run('DELETE FROM _mcp_user_identity_types WHERE user_id=?',legacy.id);
    expect(auth.getUserByNameOrId(legacy.id)?.identityType).toBe('legacy');
    const made=await call('agentbase_users_save',{...input,name:'person',identityType:'human',password:'fictional-password-123'});
    expect(made.isError).not.toBe(true);expect(auth.authenticatePassword('person','fictional-password-123')?.name).toBe('person');
    const listed=await call('agentbase_users_panel');expect(JSON.stringify(listed)).not.toContain('fictional-password');expect(JSON.stringify(listed)).not.toContain(made._meta?.issuedToken as string);
    const resources=await (await setup()).root.listTools();expect(resources.tools.find(t=>t.name==='agentbase_users_panel')?._meta).toMatchObject({'openai/ui':{entrypoints:[{type:'thread'}]}});
  });
});
