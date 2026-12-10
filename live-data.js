/** Event-driven refresh coordinator. No interval or requests while idle. */
export function createLiveDataController({context,isBusy,read,apply,notice,delay=60}){
 let epoch=0,pending=false,running=false,timer=null,stopped=false,resyncPending=false;
 function schedule(){if(!timer&&!running&&!stopped)timer=setTimeout(()=>{timer=null;void flush();},delay);}
 function invalidate(table){if(stopped)return;const c=context();if(!c){if(table===undefined||isBusy())resyncPending=true;return;}if(table!==undefined&&table!==c.table)return;pending=true;schedule();}
 async function flush(){
  if(stopped||running||!pending||isBusy())return;const c=context();if(!c){pending=false;return;}
  if(c.editing){notice('pending');return;}
  const generation=epoch;pending=false;running=true;
  try{const data=await read(c);if(stopped||generation!==epoch)return;
   if(isBusy()||context()?.editing){pending=true;return;}
   apply(data);notice(data.missing?'missing':'updated');
  }catch(error){if(!stopped&&generation===epoch)notice('error',error.message||'No se pudieron actualizar los datos.');}
  finally{running=false;if(pending&&!isBusy()&&!context()?.editing)schedule();}
 }
 return {
  invalidate,
  ready(){if(!context())resyncPending=true;else invalidate();},
  beforeAction(){epoch++;pending=false;},
  adopted(){epoch++;notice(null);if(resyncPending&&context()){resyncPending=false;pending=true;}if(pending)schedule();},
  resume(){if(pending)schedule();},
  stop(){stopped=true;epoch++;clearTimeout(timer);timer=null;},
 };
}
