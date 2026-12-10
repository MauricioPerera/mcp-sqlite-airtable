/** Demand-driven byte budget. Recheck authorization before handing a queued frame to the reader. */
export class BoundedSseQueue {
  private frames:Array<{bytes:Uint8Array;allowed:()=>boolean}>=[];
  private bytes=0;
  private waiting=false;
  private ending=false;
  private finished=false;
  constructor(private controller:ReadableStreamDefaultController<Uint8Array>,private authorized:()=>boolean,private teardown:()=>void,private maxBytes=8*1024*1024){}
  write(bytes:Uint8Array,allowed:()=>boolean=()=>true):boolean{
    if(this.ending||this.finished)return false;
    if(this.bytes+bytes.byteLength>this.maxBytes){this.close();return false;}
    this.frames.push({bytes,allowed});this.bytes+=bytes.byteLength;this.drain();return true;
  }
  pull(){if(this.finished)return;this.waiting=true;this.drain();}
  private drain(){
    if(this.finished)return;
    if(!this.authorized()){this.abort();return;}
    while(this.waiting&&this.frames.length){
      const frame=this.frames.shift()!;this.bytes-=frame.bytes.byteLength;
      if(!frame.allowed())continue;
      this.waiting=false;this.controller.enqueue(frame.bytes);
    }
    if(this.ending&&!this.frames.length){this.finished=true;this.controller.close();}
  }
  close(){if(this.ending||this.finished)return;this.ending=true;this.teardown();this.drain();}
  abort(){if(this.finished)return;this.finished=true;this.frames=[];this.bytes=0;try{this.controller.error(new Error('Acceso revocado o credencial expirada.'));}finally{this.teardown();}}
  cancel(){if(this.finished)return;this.finished=true;this.frames=[];this.bytes=0;this.teardown();}
}
