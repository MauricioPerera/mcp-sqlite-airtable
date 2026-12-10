import {afterEach,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({status:204,options:null as any,url:null as any,lookups:0,requests:0}));
vi.mock('node:dns/promises',()=>({lookup:async()=>{state.lookups++;return[{address:'93.184.216.34',family:4}];}}));
vi.mock('node:https',async()=>{
 const {EventEmitter}=await import('node:events'),{Readable}=await import('node:stream');
 return{request:(url:URL,options:any,respond:(response:any)=>void)=>{
  state.requests++;state.options=options;state.url=url;
  const req=new EventEmitter() as any;
  req.end=(body:string)=>queueMicrotask(()=>{
   const challenge=JSON.parse(body).challenge;
   const response=Readable.from(state.status===200?[Buffer.from(JSON.stringify({challenge}))]:[]);
   Object.assign(response,{statusCode:state.status,headers:{'content-type':'application/json'}});respond(response);
  });return req;
 }};
});
import {dispatchSignedWebhook,verifyStandardWebhookCallback} from '../src/events/webhookDispatcher.js';
afterEach(()=>{state.lookups=0;state.requests=0;state.status=204;});
it.each([204,205])('EGM-04 accepts ordinary HTTPS no-content success %i without an uncaught callback exception',async status=>{
 state.status=status;await expect(dispatchSignedWebhook('https://receiver.example.test/hook','{}',{})).resolves.toBeUndefined();
 expect(state.lookups).toBe(1);expect(state.url.hostname).toBe('receiver.example.test');expect(state.options.agent).toBe(false);
 const result=await new Promise(resolve=>state.options.lookup('receiver.example.test',{all:false},(error:unknown,address:string,family:number)=>resolve({error,address,family})));
 expect(result).toEqual({error:null,address:'93.184.216.34',family:4});
});
it('EGM-04 uses the same pinned transport for signed callback verification and rejects invalid response construction',async()=>{
 state.status=200;
 await expect(verifyStandardWebhookCallback({subscriptionId:'synthetic-sub',url:'https://receiver.example.test/hook',secret:'whsec_'+Buffer.alloc(32,9).toString('base64')})).resolves.toBeUndefined();
 expect(state.lookups).toBe(1);expect(state.requests).toBe(1);
 state.status=999;await expect(dispatchSignedWebhook('https://receiver.example.test/hook','{}',{})).rejects.toThrow();
});
