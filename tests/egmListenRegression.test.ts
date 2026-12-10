import {expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({next:0,active:new Map<string,unknown>(),created:[] as any[],closed:[] as string[],remote:null as null|(()=>void)}));
vi.mock('@modelcontextprotocol/client',()=>({
 StreamableHTTPClientTransport:class{},
 Client:class{
  async connect(){} setNotificationHandler(){}
  async callTool(request:any){
   if(request.name==='events_subscribe'){const id='synthetic-'+(++state.next);state.active.set(id,request.arguments);state.created.push(request.arguments);return{structuredContent:{subscription:{id,resourceUri:'sqlite://events/subscriptions/'+id},cursor:Buffer.from('{"seq":0}').toString('base64url')}};}
   if(request.name==='events_unsubscribe'){state.closed.push(request.arguments.id);state.active.delete(request.arguments.id);return{structuredContent:{unsubscribed:true}};}
   return{structuredContent:{events:[],occurrences:[],cursor:Buffer.from('{"seq":0}').toString('base64url'),hasMore:false}};
  }
  async listen(){let finish!:(reason:string)=>void;const closed=new Promise<string>(resolve=>{finish=resolve;});state.remote=()=>finish('remote');return{closed,close:async()=>finish('stopped')};}
  async close(){}
 }
}));
import {EventLogClient} from '../src/client/eventLogClient.js';
it('EGM-23 reconnect removes each old subscription before making another and uses finite leases',async()=>{
 const client=new EventLogClient({url:'http://synthetic.invalid/mcp',mode:'listen',reconnect:true});client.on('error',()=>{});
 try{await client.start();for(let i=0;i<3;i++){state.remote!();await vi.waitFor(()=>expect(state.next).toBe(i+2),{timeout:3000,interval:25});expect(state.active.size).toBe(1);expect(state.closed).toHaveLength(i+1);}
  expect(state.created.every(args=>args.ttlMs===3600000)).toBe(true);
 }finally{await client.stop();}
 expect(state.active.size).toBe(0);
});
