import {expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';

it('boots a clean installation without imported chats, credentials, webhooks, deliveries or example records',async()=>{
 const store=new SqliteStore(':memory:'),hub=new EventHub();
 const server=await startHttpServer({store,hub,host:'127.0.0.1',port:0,apiToken:'clean-install-fixture'});
 const client=new Client({name:'clean-install-test',version:'1'},{versionNegotiation:{mode:'auto'}});
 try{
  await client.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl),{requestInit:{headers:{authorization:'Bearer clean-install-fixture'}}}));
  const list=await client.callTool({name:'sqlite_list_tables',arguments:{}});expect(list.isError).not.toBe(true);
  const tables=(list.structuredContent as any).tables as Array<{name:string;rowCount:number}>;
  expect(tables.every(table=>table.rowCount===0)).toBe(true);
  expect(tables.map(table=>table.name)).not.toContain('chat');expect(tables.map(table=>table.name)).not.toContain('posts');
  const db=store.getDriver();
  for(const name of ['_mcp_users','_mcp_api_keys','_mcp_subscriptions','_mcp_webhooks','_mcp_webhook_outbox','_mcp_webhook_attempts','_mcp_webhook_receipts','_mcp_trash','_mcp_chat_channels','_mcp_chat_messages','_mcp_chat_versions','_mcp_chat_events','_mcp_chat_deliveries']){
   expect(db.get<{count:number}>(`SELECT COUNT(*) AS count FROM "${name}"`)?.count,name).toBe(0);
  }
 }finally{await client.close();await server.close();store.close();}
});
