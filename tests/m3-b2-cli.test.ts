// TEST ONLY. Exercise the compiled CLI and the documented, optional review route.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {authorization,fixture,id,source_ref} from './handoff-fixture.ts';

const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
test('TEST ONLY bundled CLI respects Memory from the environment, draft provenance, review and preview gates',t=>{
  const {db,root,mem,rev,work}=fixture(t,1,1);
  const initial=readFileSync(db),listing=readdirSync(mem,{recursive:true}).sort();
  function call(args:string[],exit=0){
    const p=spawnSync(process.execPath,[cli,'--project',id,...args],{encoding:'utf8',cwd:root,
      env:{...process.env,GAMEPLAY_RELAY_HOME:mem}});
    assert.equal(p.status,exit,p.stderr+p.stdout);
    return JSON.parse(p.stdout);
  }
  const version=call(['--version']);
  for(const key of ['draft','doctor_review'])assert.ok(version.capabilities.includes(key));
  assert.equal(call(['doctor','--checks','review']).revision,rev);
  const bad=join(mem,'projects',id,'draft.json');
  const skeleton=join(root,'纸灯 草稿.json');
  const input=join(root,'approved.json'),out=join(root,'delta.json');
  const read=(f:string)=>JSON.parse(readFileSync(f,'utf8'));
  const refuse=(args:string[],code:string)=>{
    const {error}=call(['draft',...args],1);
    assert.equal(error.code,code);assert.equal(error.retry_policy,'stop');
    if(code==='UNSAFE_PATH'&&args.includes('--out'))assert.match(error.next_step,/primary and evidence workspaces/);
  };
  refuse(['--out',bad],'UNSAFE_PATH');
  refuse(['--input',join(mem,'projects',id,'binding.json')],'UNSAFE_PATH');
  assert.equal(call(['draft','--requested-action','edit','--out',skeleton]).status,'draft');
  refuse(['--out',skeleton],'EEXIST');
  const template=read(skeleton);
  assert.ok(template.context_token&&!template.authorization);
  const guide=readFileSync(new URL('../skills/gameplay-relay/references/review.md',import.meta.url),'utf8');
  const candidates=JSON.parse(guide.split('```json')[1].split('```')[0]);
  writeFileSync(input,JSON.stringify({...template,candidates}));
  const pending=call(['draft','--input',input]);
  assert.equal(pending.status,'needs_review');
  assert.deepEqual(pending.pending_ids,['mark','next']);
  const selected={...template,source_ref,authorization,review:'TEST ONLY seven categories checked',
    candidates,approved_ids:['next','mark']};
  writeFileSync(input,JSON.stringify(selected));
  refuse(['--input',input,'--out',bad],'UNSAFE_PATH');
  assert.ok(!existsSync(bad));
  const unsafeDelta=join(work,'delta.json');
  refuse(['--input',input,'--out',unsafeDelta],'UNSAFE_PATH');
  assert.ok(!existsSync(unsafeDelta));
  const ready=call(['draft','--input',input,'--out',out]);
  assert.equal(ready.status,'ready_for_preview');
  assert.equal(ready.checked_records,1);
  assert.deepEqual(ready.approved_ids,['mark','next']);
  assert.ok(!ready.draft&&!ready.events&&!ready.request_id&&!ready.execution_authority);
  const prepared=join(root,'prepared.json');
  const args=['prepare','--input',out,'--out',prepared];
  assert.equal(call(args,1).error.code,'PREVIEW_REQUIRED');
  assert.ok(!existsSync(prepared));
  const preview=call([...args,'--preview-resume']);
  assert.equal(preview.preview.requested_action,'edit');
  assert.equal(preview.candidate_revision,read(prepared).handoff.candidate_revision);
  assert.deepEqual(readFileSync(db),initial);
  assert.deepEqual(readdirSync(mem,{recursive:true}).sort(),listing);
  const receipt=call(['append','--verify','--input',prepared]);
  assert.equal(receipt.verification.status,'passed');
  assert.equal(receipt.committed_revision,preview.candidate_revision);
  const saved=readFileSync(db);
  const stale=call(['draft','--input',input],1).error;
  assert.equal(stale.code,'STALE_REVISION');
  assert.deepEqual(readFileSync(db),saved);
});
