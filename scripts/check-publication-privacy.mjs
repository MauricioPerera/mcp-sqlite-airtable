import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const publicJson=new Set(['package.json','package-lock.json','tsconfig.json','tsconfig.worker.json','docs/inventory.json']);
const reservedEmail=domain=>/(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/.test(domain);

/** Return locations and rule names only, never the private value itself. */
export function publicationFindings(path,bytes) {
  const findings=[];
  const add=(rule,line=1)=>findings.push({path,rule,line});
  if(/(?:^|\/)(?:data|backups?|exports?|snapshots?|artifacts?|evidence|private|\.local)(?:\/|$)/i.test(path))add('private-directory');
  if(/\.(?:db|db3|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$|\.(?:zip|tgz|tar|gz|bak|backup|dump|log|jsonl|ndjson|csv|tsv|pem|key|p12|pfx)$/i.test(path))add('runtime-data-or-archive');
  if(/(?:^|\/)\.env(?:\..*)?$|(?:^|\/)\.dev\.vars(?:\..*)?$/i.test(path)&&!path.endsWith('.example'))add('environment-file');
  if(path.endsWith('.json')&&!publicJson.has(path))add('unreviewed-json-export');
  if(bytes.subarray(0,16).equals(Buffer.from('SQLite format 3\0')))add('sqlite-binary');
  const text=bytes.toString('utf8');
  const rules=[
    ['private-key',/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
    ['provider-secret',/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,}|sk_(?:live|test)_[A-Za-z0-9]{20,}|sk-proj-[A-Za-z0-9_-]{35,}|AKIA[A-Z0-9]{16})\b/g],
    ['instance-address',/\b(?:[A-Za-z0-9-]+\.)+hstgr\.cloud\b|\bsrv\d{5,}\b/g],
    ['personal-chat-or-app',/https:\/\/chatgpt\.com\/(?:c|dots|mcp-app)\/[A-Za-z0-9_~.-]{24,}/g],
    ['live-user-id',/\busr_[a-f0-9]{12,}\b/g],
    ['database-dump',/^-- (?:PostgreSQL|SQLite) database dump/gm],
    ['private-home-path',/\b[A-Z]:[\\/]+Users[\\/]+(?!TU_USUARIO\b|YOUR_USER\b|USERNAME\b|<)[A-Za-z0-9_-]+/gi],
  ];
  for(const [rule,pattern] of rules)for(const match of text.matchAll(pattern))add(rule,text.slice(0,match.index).split('\n').length);
  for(const match of text.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g)){
    if(!reservedEmail(match[1].toLowerCase())&&!['github.com','users.noreply.github.com'].includes(match[1].toLowerCase()))add('non-example-email',text.slice(0,match.index).split('\n').length);
  }
  for(const match of text.matchAll(/\b(?:MCP_API_TOKEN|CLOUDFLARE_API_TOKEN|GITHUB_TOKEN|STRIPE_WEBHOOK_SECRET)\s*[:=]\s*["']?([A-Za-z0-9_+/=-]{24,})/g)){
    if(!/^(?:reemplaza|change_me|your_|example|fixture|test|synthetic)/i.test(match[1]))add('configured-secret',text.slice(0,match.index).split('\n').length);
  }
  return findings;
}

export function checkPublication(root=process.cwd()) {
  const paths=execFileSync('git',['ls-files','--cached','-z'],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  if(paths.some(path=>/[\r\n]/.test(path)))throw new Error('No se admiten nombres de archivo con saltos de línea para publicar.');
  const objects=execFileSync('git',['cat-file','--batch'],{cwd:root,input:paths.map(path=>':'+path).join('\n')+'\n',maxBuffer:64*1024*1024});
  let offset=0;
  return paths.flatMap(path=>{const end=objects.indexOf(10,offset),header=objects.subarray(offset,end).toString('utf8'),match=/ blob (\d+)$/.exec(header);if(!match)throw new Error('No se pudo leer un archivo del índice Git.');const size=Number(match[1]),bytes=objects.subarray(end+1,end+1+size);offset=end+1+size+1;return publicationFindings(path,bytes);});
}

export function checkHistory(root=process.cwd(),revisions=['HEAD']) {
  const entries=execFileSync('git',['rev-list','--objects',...revisions,'--'],{cwd:root,encoding:'utf8'}).trim().split('\n').filter(Boolean).map(line=>{const space=line.indexOf(' ');return{oid:space<0?line:line.slice(0,space),path:space<0?null:line.slice(space+1)};});
  const objects=execFileSync('git',['cat-file','--batch'],{cwd:root,input:entries.map(entry=>entry.oid).join('\n')+'\n',maxBuffer:128*1024*1024});
  let offset=0;const findings=[];
  for(const entry of entries){const end=objects.indexOf(10,offset),header=objects.subarray(offset,end).toString(),match=/ (\w+) (\d+)$/.exec(header);if(!match)throw new Error('No se pudo revisar un objeto Git.');const size=Number(match[2]),bytes=objects.subarray(end+1,end+1+size);offset=end+1+size+1;if(match[1]==='blob'&&entry.path)findings.push(...publicationFindings(entry.path,bytes));}
  const identities=execFileSync('git',['log','--format=%ae%n%ce',...revisions,'--'],{cwd:root,encoding:'utf8'}).trim().split('\n');
  if(identities.some(identity=>!/@(?:users\.noreply\.github\.com|github\.com)$/.test(identity)))findings.push({path:'Git history identity',rule:'use-github-noreply-email',line:1});
  return findings;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const history=process.argv.find(arg=>arg.startsWith('--history='));
  const prePush=process.argv.includes('--pre-push');
  const revisions=prePush?readFileSync(0,'utf8').trim().split('\n').filter(Boolean).map(line=>line.split(' ')[1]).filter(sha=>!/^0+$/.test(sha)):history?[history.slice('--history='.length)]:null;
  if(revisions?.some(revision=>!(/^[a-f0-9]{40,64}$/.test(revision)||revision==='HEAD')))throw new Error('Revisión Git inválida.');
  const findings=revisions?revisions.length?checkHistory(process.cwd(),revisions):[]:checkPublication();
  const staged=process.argv.includes('--staged');
  const identities=staged?[execFileSync('git',['var','GIT_AUTHOR_IDENT'],{encoding:'utf8'}),execFileSync('git',['var','GIT_COMMITTER_IDENT'],{encoding:'utf8'})]:execFileSync('git',['log','-1','--format=%ae%n%ce'],{encoding:'utf8'}).trim().split('\n');
  if(identities.some(identity=>!/@(?:users\.noreply\.github\.com|github\.com)(?:>|$)/.test(identity.trim())))findings.push({path:'Git commit identity',rule:'use-github-noreply-email',line:1});
  if(findings.length){console.error(JSON.stringify({ok:false,findings},null,2));process.exitCode=1;}
  else console.log(JSON.stringify({ok:true,scope:revisions?'reachable Git history':'Git index and commit identity',privateValuesPrinted:false}));
}
import {readFileSync} from 'node:fs';
