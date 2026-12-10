import * as z from 'zod/v4';
import type {McpServer,ServerContext} from '@modelcontextprotocol/server';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {AuthPrincipal} from '../auth/authTypes.js';
import {getTrash} from '../db/trashStore.js';
import {widgetHtml} from './appWidget.js';

// Follow Bits & Bolts' separate widget/thread resources and dedicated entrypoint tools.
export const TRASH_WIDGET_URI='ui://agentbase/trash-widget-v1.html';
export const TRASH_THREAD_URI='ui://agentbase/trash-thread-v1.html';
export function attachTrashAppSurface(mcp:McpServer,store:SqliteStoreCore,principal:()=>AuthPrincipal,navigationOrigin?:string){
  const trash=getTrash(store.getDriver());
  const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
  function render(surface:'widget'|'thread',context:ServerContext){
    const envelope=context.mcpReq.envelope as Record<string,unknown>|undefined;
    const caps=(envelope?.['io.modelcontextprotocol/clientCapabilities']??mcp.server.getClientCapabilities()) as {extensions?:Record<string,unknown>}|undefined;
    console.info(JSON.stringify({event:'agentbase.trash_widget.request',surface,protocol:envelope?.['io.modelcontextprotocol/protocolVersion']??mcp.server.getNegotiatedProtocolVersion(),uiAdvertised:!!caps?.extensions?.['io.modelcontextprotocol/ui'],extensions:Object.keys(caps?.extensions??{})}));
    const actor=principal();
    const data={trash:trash.list(actor).map(item=>({...item,...(item.kind==='record'?{recordTables:trash.listRecordTables(item.id,actor)}:{})}))};
    return {content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data};
  }
  mcp.registerTool('agentbase_show_trash',{
    title:'Mostrar papelera completa',
    description:'Muestra la papelera HTML completa con tabla, casillas y paginación para restaurar registros concretos. Es una herramienta de presentación MCP Apps; no abre un formulario nativo ni restaura al invocarla.',
    inputSchema:z.object({}),annotations,
    _meta:{ui:{resourceUri:TRASH_WIDGET_URI},'openai/ui':{entrypoints:[]}},
  },async(_args,context)=>render('widget',context));
  mcp.registerTool('agentbase_trash_panel',{
    title:'Papelera de AgentBase',
    description:'Abre la papelera HTML completa como panel de esta conversación, donde el anfitrión admita entradas thread de MCP Apps. Invocarla solo lista los objetos autorizados.',
    inputSchema:z.object({}),annotations,
    _meta:{ui:{resourceUri:TRASH_THREAD_URI},'openai/ui':{entrypoints:[{type:'thread'}]}},
  },async(_args,context)=>render('thread',context));
  for(const [surface,uri] of [['widget',TRASH_WIDGET_URI],['thread',TRASH_THREAD_URI]] as const){
    mcp.registerResource(`agentbase-trash-${surface}`,uri,{title:'Papelera de AgentBase',mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{
      uri,mimeType:'text/html;profile=mcp-app',text:widgetHtml.replace('<html',`<html data-surface="${surface}"`),
      _meta:{
        'openai/ui':{preferredDisplayMode:surface==='widget'?'inline':'fullscreen',availableDisplayModes:surface==='widget'?['inline','fullscreen']:['fullscreen']},
        ui:{prefersBorder:true,csp:{connectDomains:navigationOrigin?[navigationOrigin]:[],resourceDomains:[]}},
        'openai/widgetCSP':{connect_domains:navigationOrigin?[navigationOrigin]:[],resource_domains:[]},
      },
    }]}));
  }
}
