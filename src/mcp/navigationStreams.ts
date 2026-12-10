import {randomBytes} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {AuthPrincipal} from '../auth/authTypes.js';
import type {EventHub} from '../events/eventHub.js';

/** One-use, short-lived tickets authorize metadata-only SSE, never general API access. */
export class NavigationStreams {
 private tickets=new Map<string,{principal:AuthPrincipal,expires:number}>();
 private connections=new Set<()=>void>();
 constructor(public readonly origin:string,private hub:EventHub,private snapshot:(p:AuthPrincipal)=>unknown,private resolve:(p:AuthPrincipal)=>AuthPrincipal|null,private lifetimeMs=30*60_000,private readableTable:(p:AuthPrincipal,table:string)=>boolean=()=>false){}
 issue(principal:AuthPrincipal){
  const now=Date.now();for(const [key,t] of this.tickets)if(t.expires<=now)this.tickets.delete(key);
  if(this.tickets.size>=500)throw new Error('Demasiados intentos de conexión.');
  const ticket=randomBytes(32).toString('base64url');this.tickets.set(ticket,{principal,expires:now+90_000});
  return {url:`${this.origin}/agentbase/navigation/stream?ticket=${ticket}`};
 }
 handle(req:IncomingMessage,res:ServerResponse,url:URL){
  const key=url.searchParams.get('ticket')??'',ticket=this.tickets.get(key);this.tickets.delete(key);
  const p=ticket&&ticket.expires>Date.now()?this.resolve(ticket.principal):null;
  if(req.method!=='GET'||!p){res.writeHead(401,{'cache-control':'no-store'});res.end();return;}
  if(this.connections.size>=200){res.writeHead(429);res.end();return;}
  let closed=false,seq=0,heartbeat:ReturnType<typeof setInterval>|undefined,renew:ReturnType<typeof setTimeout>|undefined,unsubscribe=()=>{};
  const cleanup=()=>{if(closed)return;closed=true;unsubscribe();clearInterval(heartbeat);clearTimeout(renew);this.connections.delete(cleanup);if(!res.writableEnded)res.end();};
  const send=(event:string,data:unknown)=>{if(!closed){if(res.writableLength>256_000){cleanup();return;}res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);}};
  const update=()=>{const current=this.resolve(ticket!.principal);if(!current){send('revoked',{});cleanup();return;}try{send('navigation',this.snapshot(current));}catch{send('renew',{});cleanup();}};
  try{unsubscribe=this.hub.addResourceListener(uri=>{
   if(uri==='sqlite://content/catalog'||uri==='sqlite://saved-views'){update();return;}
   const match=/^sqlite:\/\/tables\/([^/]+)$/.exec(uri);if(!match)return;
   const current=this.resolve(ticket!.principal);if(!current){send('revoked',{});cleanup();return;}
   if(this.readableTable(current,match[1]))send('data_changed',{table:match[1]});
  });}catch{res.writeHead(429);res.end();return;}
  this.connections.add(cleanup);res.once('close',cleanup);
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no','referrer-policy':'no-referrer'});res.flushHeaders();
  update();
  if(closed)return;
  send('data_ready',{});
  heartbeat=setInterval(()=>{if(!this.resolve(ticket!.principal)){send('revoked',{});cleanup();return;}if(!closed)res.write(': keepalive\n\n');},20_000);
  renew=setTimeout(()=>{send('renew',{});cleanup();},this.lifetimeMs);
 }
 close(){for(const close of [...this.connections])close();this.tickets.clear();}
}
