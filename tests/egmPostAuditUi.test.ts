import {afterEach,expect,it} from 'vitest';
import {runInNewContext} from 'node:vm';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {AuthStore} from '../src/auth/authStore.js';
import {UiStore} from '../src/ui/uiStore.js';
import {CreateUiPageInputSchema} from '../src/ui/uiTypes.js';
import {handleUiRequest} from '../src/ui/htmxRouter.js';
import {attachEntryForms} from '../src/mcp/entryForms.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {formatDatetimeInput,parseDatetimeForm} from '../src/ui/dateTimeForm.js';
import {renderSetupHtml} from '../src/setup/uiHtml.js';
const cleanup:Array<()=>unknown>=[];afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function fixture(){const store=new SqliteStore(':memory:'),hub=new EventHub(),at=new AirtableEngine(store,hub),authStore=new AuthStore(store.getDriver()),uiStore=new UiStore(store.getDriver());cleanup.push(()=>{at.dispose();store.close();});return{store,hub,airtable:at,at,authStore,uiStore,principal:root};}
async function page(){const f=fixture();f.at.createTable({slug:'flags',fields:[{name:'name',type:'text'},{name:'due',type:'datetime'},{name:'active',type:'checkbox'},{name:'tags',type:'multi_select',options:{choices:['A','B']}}]});f.at.createRecord('default','flags',{name:'Before',due:'2026-12-09T18:30:00.000Z',active:true,tags:['A']});f.uiStore.createPage(CreateUiPageInputSchema.parse({slug:'flags-ui',type:'table',title:'Flags',table:'flags',allowUpdate:true,accessMode:'authenticated',liveSse:false}));const response=await handleUiRequest(new Request('https://fixture.example/app/flags-ui'),f),html=await response.text(),csrf=[...html.matchAll(/name="_csrf"\s+value="([^"]+)"/g)].at(-1)![1];return{...f,html,csrf};}
it('EGM-N04 local datetime controls preserve the exact unchanged instant and convert edits in the configured zone',()=>{
 const original='2026-12-09T18:30:00.000Z';expect(formatDatetimeInput(original)).toBe('2026-12-09T12:30:00.000');expect(parseDatetimeForm('2026-12-09T12:30',original)).toBe(original);expect(parseDatetimeForm('2026-12-09T12:31',original)).toBe('2026-12-09T18:31:00.000Z');expect(parseDatetimeForm('',original)).toBeNull();expect(()=>parseDatetimeForm('2026-02-30T10:00','')).toThrow();
 expect(()=>parseDatetimeForm('2026-03-08T02:30','','America/New_York')).toThrow(/no existe/);expect(parseDatetimeForm('2026-11-01T01:30','2026-11-01T06:30:00Z','America/New_York')).toBe('2026-11-01T06:30:00Z');
});
it('EGM-N04/N16 a rendered form clears unchecked/empty controls while preserving an unchanged date; JSON PATCH omissions stay partial',async()=>{
 const f=await page();expect(f.html).toContain('value="2026-12-09T12:30:00.000"');expect(f.html).toContain('name="active" value="false"');expect(f.html).toContain('name="tags" value=""');
 const fields=new URLSearchParams({_csrf:f.csrf,name:'After',active:'false',tags:'',due:'2026-12-09T12:30','_mcp_datetime.due':'2026-12-09T18:30:00.000Z'});
 const patch=await handleUiRequest(new Request('https://fixture.example/app/flags-ui/records/1',{method:'PATCH',headers:{'content-type':'application/x-www-form-urlencoded'},body:fields}),f);expect(patch.status).toBe(200);expect(f.at.getRecord('default','flags',1)).toMatchObject({name:'After',active:false,tags:[],due:'2026-12-09T18:30:00.000Z'});
 f.at.updateRecord('default','flags',1,{active:true,tags:['A']});const response=await handleUiRequest(new Request('https://fixture.example/app/flags-ui/records/1',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({_csrf:f.csrf,name:'JSON only'})}),f);expect(response.status).toBe(200);expect(f.at.getRecord('default','flags',1)).toMatchObject({name:'JSON only',active:true,tags:['A']});
 fields.append('active','true');fields.append('tags','B');expect((await handleUiRequest(new Request('https://fixture.example/app/flags-ui/records/1',{method:'PATCH',headers:{'content-type':'application/x-www-form-urlencoded'},body:fields}),f)).status).toBe(200);expect(f.at.getRecord('default','flags',1)).toMatchObject({active:true,tags:['B']});
});
it('EGM-N06 applies current page policy after bounded asynchronous body consumption',async()=>{
 const f=await page();let finish!:()=>void;const stream=new ReadableStream<Uint8Array>({start(controller){finish=()=>{controller.enqueue(new TextEncoder().encode(new URLSearchParams({_csrf:f.csrf,name:'Must not save'}).toString()));controller.close();};}});
 const response=handleUiRequest(new Request('https://fixture.example/app/flags-ui/records/1',{method:'PATCH',headers:{'content-type':'application/x-www-form-urlencoded'},body:stream,duplex:'half'} as any),f);f.uiStore.updatePage('flags-ui',{allowUpdate:false});finish();expect((await response).status).toBe(403);expect(f.at.getRecord('default','flags',1)?.name).toBe('Before');
});
it('EGM-N15 typed entry forms save valid cross-base choices',async()=>{
 const f=fixture();f.at.createBase('crm','CRM');f.at.createBase('sales','Sales');f.at.createTable({baseId:'crm',slug:'customers',fields:[{name:'name',type:'text'}]});f.at.createTable({baseId:'sales',slug:'orders',fields:[{name:'name',type:'text'},{name:'customer',type:'link',options:{targetBaseId:'crm',targetTable:'customers'}}]});const customer=f.at.createRecord('crm','customers',{name:'Customer'}).row;
 const tools=new Map<string,(args:any)=>any>();attachEntryForms({registerTool(name:string,spec:any,fn:any){tools.set(name,args=>fn(spec.inputSchema.parse(args)));}} as any,f.store,()=>root,f.at);const opened=(await tools.get('agentbase_entry_form')!({table:'sales__orders'})).structuredContent.entryForm;expect(opened.fields.find((field:any)=>field.name==='customer').choices[0].value).toBe(String(customer.id));const saved=await tools.get('agentbase_submit_entry')!({token:opened.token,data:{name:'Order',customer:customer.id}});expect(saved.structuredContent.entrySaved).toBe(true);expect(f.at.getRecord('sales','orders',saved.structuredContent.recordId)?.customer).toBe(String(customer.id));
});
it('EGM-N05 copied setup client command uses the environment and never places a synthetic token in argv',async()=>{
 const html=renderSetupHtml({csrfToken:'fixture-csrf',workerName:'fixture-worker'}),body=/getElementById\('copySnippetBtn'\)\.addEventListener\('click', async \(\) => \{([\s\S]*?)\n    \}\);/.exec(html)![1];let copied='';await runInNewContext('(async()=>{'+body+'})()',{workerNameInput:{value:'fixture-worker'},tokenInput:{value:'SYNTHETIC_SECRET_MUST_NOT_APPEAR'},navigator:{clipboard:{writeText:async(value:string)=>{copied=value;}}},showBanner(){}});expect(copied).toContain('npm run client');expect(copied).not.toContain('SYNTHETIC_SECRET_MUST_NOT_APPEAR');expect(copied).not.toContain('--token');const snippetBox={textContent:''};const visible=/function updateSnippet\(\) \{([\s\S]*?)\n    \}/.exec(html)![1];runInNewContext(visible,{workerNameInput:{value:'fixture-worker'},tokenInput:{value:'SYNTHETIC_SECRET_MUST_NOT_APPEAR'},snippetBox});expect(snippetBox.textContent).toContain(copied);expect(snippetBox.textContent).not.toContain('--token');expect(snippetBox.textContent).not.toContain('SYNTHETIC_SECRET_MUST_NOT_APPEAR');
});
