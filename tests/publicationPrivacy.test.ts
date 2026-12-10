import {expect,it} from 'vitest';
import {publicationFindings,checkPublication,checkHistory} from '../scripts/check-publication-privacy.mjs';
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,basename} from 'node:path';
import {execFileSync} from 'node:child_process';

it.each(['private/chat.json','data/current.db','backup.zip','.env.production'])('blocks private publication paths: %s',path=>{
 expect(publicationFindings(path,Buffer.from('{}'))).not.toHaveLength(0);
});
it('detects a SQLite database regardless of its filename',()=>{
 expect(publicationFindings('src/disguised.ts',Buffer.from('SQLite format 3\0payload'))).toContainEqual(expect.objectContaining({rule:'sqlite-binary'}));
});
it('detects provider credentials without echoing their values',()=>{
 const secret='gh'+'p_'+'A'.repeat(36);const findings=publicationFindings('src/config.ts',Buffer.from(`const token='${secret}'`));
 expect(findings).toContainEqual(expect.objectContaining({rule:'provider-secret'}));expect(JSON.stringify(findings)).not.toContain(secret);
});
it('detects instance references and private chat links',()=>{
 const host='srv'+'9876543'+'.hstgr.cloud',chat='https://chatgpt.com/'+'c/'+'a'.repeat(32);
 const rules=publicationFindings('README.md',Buffer.from(host+' '+chat)).map(f=>f.rule);
 expect(rules).toContain('instance-address');expect(rules).toContain('personal-chat-or-app');
});
it('allows public configuration placeholders and reserved example addresses',()=>{
 expect(publicationFindings('.dev.vars.example',Buffer.from('MCP_API_TOKEN=CHANGE_ME_BEFORE_DEPLOY\nCONTACT=editor@example.com'))).toEqual([]);
 expect(publicationFindings('src/config.ts',Buffer.from('const token=process.env.MCP_API_TOKEN;'))).toEqual([]);
});
it('blocks a configured generic API secret',()=>{
 const findings=publicationFindings('config.ts',Buffer.from('MCP_API_TOKEN='+'A'.repeat(40)));
 expect(findings).toContainEqual(expect.objectContaining({rule:'configured-secret'}));
});
it('inspects the staged bytes even when the working copy was subsequently cleaned',()=>{
 const folder=mkdtempSync(join(tmpdir(),'agentbase-publication-fixture-'));
 try{
  execFileSync('git',['init','-q'],{cwd:folder});
  const secret='gh'+'p_'+'A'.repeat(36);
  writeFileSync(join(folder,'README.md'),secret);execFileSync('git',['add','README.md'],{cwd:folder});
  writeFileSync(join(folder,'README.md'),'Clean working copy');
  expect(checkPublication(folder)).toContainEqual(expect.objectContaining({path:'README.md',rule:'provider-secret'}));
 }finally{
  expect(realpathSync(folder)).toBe(resolve(folder));expect(basename(folder).startsWith('agentbase-publication-fixture-')).toBe(true);
  rmSync(folder,{recursive:true,force:true});
 }
});
it('finds private content in an earlier commit after the file was removed from the current tree',()=>{
 const folder=mkdtempSync(join(tmpdir(),'agentbase-publication-fixture-'));
 const git=(...args:string[])=>execFileSync('git',args,{cwd:folder,env:{...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@users.noreply.github.com',GIT_COMMITTER_EMAIL:'fixture@users.noreply.github.com'}});
 try{
  git('init','-q');const file=join(folder,'README.md');writeFileSync(file,'gh'+'p_'+'A'.repeat(36));git('add','README.md');
  git('-c','commit.gpgsign=false','commit','--quiet','--no-verify','-m','Synthetic fixture');
  writeFileSync(file,'Public documentation');git('add','README.md');git('-c','commit.gpgsign=false','commit','--quiet','--no-verify','-m','Remove synthetic private content');
  expect(checkPublication(folder)).toEqual([]);
  expect(checkHistory(folder)).toContainEqual(expect.objectContaining({rule:'provider-secret'}));
 }finally{
  expect(realpathSync(folder)).toBe(resolve(folder));expect(basename(folder).startsWith('agentbase-publication-fixture-')).toBe(true);rmSync(folder,{recursive:true,force:true});
 }
});
