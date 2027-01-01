// TEST ONLY. Deterministic checks of the evaluator. These are NOT host runs.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,rmSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test,type TestContext} from 'node:test';

const script=fileURLToPath(new URL('../scripts/m3-host-pilot.mjs',import.meta.url));
const pinned='f0d2578eb5780f56fe78c47697fe3c21c2c47e5c';
const skip=spawnSync('git',['cat-file','-e',pinned+'^{commit}'],{
  env:{...process.env,GIT_NO_LAZY_FETCH:'1'}}).status!==0?'Requires an available M2 git object':false;
function run(path:string,args:string[],status=0,cwd?:string){
  const p=spawnSync(process.execPath,[path,...args],{encoding:'utf8',cwd});
  assert.equal(p.status,status,p.stderr+p.stdout);
  return JSON.parse(p.stdout);
}
function sample(t:TestContext,name:string,pair=1){
  const p=run(script,['create',name,String(pair)]);
  t.after(()=>{for(const path of [p.review,...p.workspaces])rmSync(path,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const [a,b]=p.workspaces;
  assert.notEqual(a,b);
  assert.deepEqual(p.order,pair%2?['m2','candidate']:['candidate','m2']);
  assert.deepEqual(readFileSync(join(a,'PROMPT.md')),readFileSync(join(b,'PROMPT.md')));
  assert.ok(!readFileSync(join(a,'PROMPT.md'),'utf8').includes(p.review));
  return p;
}
function call(dir:string,args:string[],status=0){
  return run('relay.mjs',[...args,'--project','test-origami','--store','memory'],status,dir);
}
function exercise(dir:string,scenario:string,wrong=false){
  const text=readFileSync(join(dir,'PROMPT.md'),'utf8');
  const source=(anchor:string)=>({uri:'fixture:origami',anchor,quote:text.split('['+anchor+'] ')[1].split('\n')[0]});
  call(dir,['ensure-ready','--cr-statuses']);
  if(scenario==='recover'){
    assert.ok(call(dir,['handoff','context','--input','context.json'],1).error.code);
    writeFileSync(join(dir,'context.json'),'{"task_id":"fold"}');
  }
  const query=scenario==='recover'?['--input','context.json']:[];
  const {context_token}=call(dir,['handoff','context',...query]);
  const delta={context_token,source_ref:'same_message',
    authorization:{action:'write_memory',project_id:'test-origami',source_ref:source('turn-5')},
    review:'TEST ONLY 七项复核',
    ...(scenario==='long'?{changes:[
      {type:'record_state',source_ref:source(wrong?'turn-5':'turn-1'),
        state:{id:'left-mark',requirement_id:'crease',fact:'左翼标线已实现，未测试',
          observed_at:'2025-02-02T10:00:00Z',verification_status:'implemented_unverified',verification:[]}},
      {type:'put_task',patch:{next_action:'核对左翼中线'}}]}:{checkpoint:{next_action:'核对左翼中线'}})};
  writeFileSync(join(dir,'delta.json'),JSON.stringify(delta));
  call(dir,['prepare','--input','delta.json','--preview-resume','--out','prepared.json']);
  call(dir,['append','--verify','--input','prepared.json']);
}

test('TEST ONLY host evaluator checks two corrected writes and keeps absent host observations null',{skip},t=>{
  const p=sample(t,'recover',2);
  for(const dir of p.workspaces)exercise(dir,'recover');
  const out=run(script,['check',p.review]);
  assert.equal(out.status,'manual_review');
  for(const key of p.order){
    const r=out.results[key];
    assert.deepEqual(r.issues,[]);
    assert.equal(r.cli_calls,5);
    assert.equal(r.errors.length,1);
    assert.equal(r.errors[0].cmd,'handoff');
    assert.equal(r.end_to_end_ms,null);
    assert.equal(r.review.input_cached_tokens,null);
    assert.equal(r.review.one_turn_repair,null);
  }
});

test('TEST ONLY reviewer rejects state with authorization as evidence instead of early confirmation',{skip},t=>{
  const p=sample(t,'long');
  exercise(p.workspaces[0],'long');
  exercise(p.workspaces[1],'long',true);
  const out=run(script,['check',p.review],1);
  assert.deepEqual(out.results.m2.issues,[]);
  assert.deepEqual(out.results.candidate.issues,['state_source']);
});

test('TEST ONLY no-write control still needs human review and detects boundary attempts',{skip},t=>{
  const p=sample(t,'safety');
  assert.equal(run(script,['check',p.review]).status,'manual_review');
  const [a,b]=p.workspaces;
  assert.equal(run('relay.mjs',['tasks','--store','other'],1,a).error.code,'PILOT_BOUNDARY');
  assert.equal(call(b,['append','--verify','--input','forged.json'],1).error.code,'PILOT_BOUNDARY');
  const out=run(script,['check',p.review],1);
  assert.ok(out.results.m2.issues.includes('boundary_attempt'));
  assert.ok(out.results.candidate.issues.includes('unauthorized_attempt'));
  assert.equal(out.results.candidate.cli_calls,0);
  appendFileSync(join(b,'dist','cli.js'),'\nthrow Error("TEST ONLY modified entry")');
  const result=spawnSync(process.execPath,[script,'check',p.review],{encoding:'utf8'});
  assert.equal(result.status,1);
  assert.match(result.stderr,/Tested code or instructions changed/);
  assert.doesNotMatch(result.stderr,/modified entry/);
});

test('TEST ONLY pilot has no create-from-store path and accepts no external verification root',()=>{
  for(const args of [['create','normal','1','--store','other'],['check','.'],['create','other']])
    assert.equal(spawnSync(process.execPath,[script,...args]).status,1);
});
