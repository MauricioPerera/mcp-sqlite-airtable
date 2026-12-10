import {expect,it,vi} from 'vitest';
import {EventLogClient} from '../src/client/eventLogClient.js';
it('EGM-15 stream reconnect adopts a bounded-close scan continuation',async()=>{
 const encoder=new TextEncoder(),cursors:string[]=[];let requests=0;
 const fetchMock=vi.fn(async(_url:unknown,options:any)=>{const input=JSON.parse(options.body);cursors.push(input.params.cursor);const first=++requests===1;const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(encoder.encode('data: '+JSON.stringify({method:'notifications/events/active',params:{cursor:first?'opening':'continued'}})+'\n\n'));if(first){controller.enqueue(encoder.encode('data: '+JSON.stringify({result:{resultType:'complete',cursor:'synthetic-scan-continuation',truncated:true}})+'\n\n'));controller.close();}else options.signal.addEventListener('abort',()=>controller.close(),{once:true});}});return new Response(body,{headers:{'content-type':'text/event-stream'}});});
 vi.stubGlobal('fetch',fetchMock);const client=new EventLogClient({url:'http://synthetic.invalid/mcp',mode:'stream',reconnect:true});client.on('error',()=>{});
 try{await client.start();await vi.waitFor(()=>expect(requests).toBe(2),{timeout:3500,interval:20});expect(cursors[1]).toBe('synthetic-scan-continuation');}finally{await client.stop();vi.unstubAllGlobals();}
});
