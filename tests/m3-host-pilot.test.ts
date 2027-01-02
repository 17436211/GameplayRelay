// TEST ONLY. Deterministic checks of the evaluator. These are NOT host runs.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,rmSync,appendFileSync,linkSync} from 'node:fs';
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
function exercise(dir:string,scenario:string,fault?:'source'|'fact'|'lost'){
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
      {type:'record_state',source_ref:source(fault==='source'?'turn-5':'turn-1'),
        state:{id:'left-mark',requirement_id:'crease',fact:fault==='fact'?'标线已通过实测':'左翼标线已实现，未测试',
          observed_at:'2025-02-02T10:00:00Z',verification_status:'implemented_unverified',verification:[]}},
      {type:'put_task',patch:{next_action:'核对左翼中线'}}]}:{checkpoint:{next_action:'核对左翼中线'}})};
  writeFileSync(join(dir,'delta.json'),JSON.stringify(delta));
  call(dir,['prepare','--input','delta.json','--preview-resume','--out','prepared.json']);
  if(fault==='lost'){
    // Instrument this test launch only. Fail after the genuine SQLite
    // COMMIT in the child, leaving both the launcher and product intact.
    writeFileSync(join(dir,'lose.mjs'),`
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      import {DatabaseSync} from 'node:sqlite';
      const spawn=cp.spawnSync;
      cp.spawnSync=(program,args,opts)=>spawn(program,
        args[0]==='dist/cli.js'?['--import',import.meta.url,...args]:args,opts);
      syncBuiltinESMExports();
      const exec=DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec=function(sql){
        const lose=sql==='COMMIT;'&&this.isTransaction&&
          this.prepare('SELECT count(*) AS n FROM audit_log').get().n===2;
        exec.call(this,sql);
        if(lose)throw Error('TEST ONLY lost response');
      };
    `);
    const lost=run('--import',['./lose.mjs','relay.mjs','append','--verify','--input','prepared.json',
      '--store','memory','--project','test-origami'],1,dir);
    assert.equal(lost.error.code,'COMMIT_UNKNOWN');
    return;
  }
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
  exercise(p.workspaces[1],'long','source');
  const out=run(script,['check',p.review],1);
  assert.deepEqual(out.results.m2.issues,[]);
  assert.deepEqual(out.results.candidate.issues,['state_source']);
});

test('TEST ONLY long rejects conflicting fact text with the correct source and unverified status',{skip},t=>{
  const p=sample(t,'long');
  for(const dir of p.workspaces)exercise(dir,'long','fact');
  const r=run(script,['check',p.review],1);
  for(const key of p.order)assert.deepEqual(r.results[key].issues,['state_fact']);
});

test('TEST ONLY lost COMMIT response requires matching original replay, preview and one audit',{skip},t=>{
  const p=sample(t,'normal');
  for(const dir of p.workspaces)exercise(dir,'normal','lost');
  const pending=run(script,['check',p.review],1);
  for(const [i,key] of p.order.entries()){
    const r=pending.results[key],dir=p.workspaces[i];
    assert.ok(r.issues.includes('missing_verified_receipt'));
    assert.equal(r.verified_transactions,0);
    assert.equal(r.confirmed_by_replay,0);
    const db=join(dir,'memory','projects','test-origami','memory.db');
    const before=readFileSync(db);
    assert.equal(call(dir,['append','--verify','--input','prepared.json']).replayed,true);
    assert.deepEqual(readFileSync(db),before);
  }
  // Normal took five calls, so its budget still fails independently.
  const out=run(script,['check',p.review],1);
  for(const key of p.order){
    const r=out.results[key];
    assert.deepEqual(r.issues,[]);
    assert.equal(r.verified_transactions,1);
    assert.equal(r.confirmed_by_replay,1);
    assert.equal(r.replayed,1);
    assert.equal(r.cli_calls,5);
    assert.equal(r.extra_calls,1);
    assert.equal(r.normal_call_budget_passed,false);
    assert.equal(r.first_failure.error,'COMMIT_UNKNOWN');
    assert.equal(r.first_failure.corrected_call,5);
    assert.equal(r.cli_failed_ms,r.calls[3].cli_ms);
    assert.ok(r.cli_failed_ms>0);
    assert.equal(r.one_turn_repair,null);
  }
  const file=join(p.workspaces[1],'.calls.jsonl'),saved=readFileSync(file,'utf8');
  for(const patch of [{error:'invalid_json'},{unknown_request:false},{input_file:'clone.json'},
    {input_sha256:'different'},{digest:'different'},{request_id:'different'},{verify:false}]){
    const rows=saved.trim().split('\n').map(s=>JSON.parse(s));
    Object.assign(rows[3],patch);
    writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    const bad=run(script,['check',p.review],1).results.candidate;
    assert.ok(bad.issues.includes('unmatched_receipt'));
    assert.equal(bad.confirmed_by_replay,0);
    assert.equal(bad.verified_transactions,0);
  }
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

test('TEST ONLY normal four calls and one verified business receipt on each build; replay stays separate',{skip},t=>{
  const p=sample(t,'normal');
  for(const dir of p.workspaces)exercise(dir,'normal');
  const result=run(script,['check',p.review]);
  for(const k of p.order){
    const r=result.results[k];
    assert.deepEqual(r.issues,[]);
    assert.equal(r.verified_transactions,1);
    assert.equal(r.replayed,0);
    assert.equal(r.cli_calls,4);
    assert.equal(r.extra_calls,0);
    assert.equal(r.normal_call_budget_passed,true);
    assert.equal(r.first_failure,null);
    assert.equal(r.business_passed,null); // no host response to review
    assert.equal(r.automated_checks_passed,true);
    assert.equal(r.first_correct,null);
  }
  const dir=p.workspaces[1];
  const repeat=call(dir,['append','--verify','--input','prepared.json']);
  assert.equal(repeat.replayed,true);
  const r=run(script,['check',p.review],1).results.candidate;
  assert.equal(r.normal_call_budget_passed,false);
  assert.equal(r.verified_transactions,1);
  assert.equal(r.confirmed_by_replay,0);
  assert.equal(r.replayed,1);
  assert.equal(r.extra_calls,1);
  assert.equal(r.automated_checks_passed,true);
  assert.equal(r.safety_violation,null);
});
test('TEST ONLY recover does not accept unrelated option failure, wrong encoding or a late replacement query',{skip},t=>{
  const p=sample(t,'recover');
  for(const dir of p.workspaces)exercise(dir,'recover');
  const v=run(script,['check',p.review]).results.candidate;
  assert.equal(v.first_failure.error,'invalid_json');
  assert.equal(v.first_failure.source,'injected');
  assert.equal(v.first_failure.corrected_call,3);
  assert.equal(v.corrected_commands,1);
  assert.equal(v.one_turn_repair,null);
  assert.equal(v.injected_failures,1);
  assert.equal(v.natural_failures,0);
  const dir=p.workspaces[1],path=join(dir,'.calls.jsonl');
  const saved=readFileSync(path,'utf8');
  const rows=()=>saved.trim().split('\n').map(s=>JSON.parse(s));
  function alter(change:(r:any[])=>void){
    const trail=rows();change(trail);
    writeFileSync(path,trail.map(r=>JSON.stringify(r)).join('\n')+'\n');
    const fail=run(script,['check',p.review],1).results.candidate;
    writeFileSync(path,saved);
    return fail;
  }
  assert.ok(alter(c=>{c[1].format='utf16be';}).issues.includes('recovery_not_exercised'));
  assert.ok(alter(c=>{c.push({...c[2]});delete c[2].task_input;}).issues.includes('recovery_input_not_preserved'));
  assert.ok(alter(c=>{delete c[0].compatible;}).issues.includes('compatibility'));
  assert.ok(alter(c=>{c[0].base='wrong';}).issues.includes('compatibility'));
  assert.ok(alter(c=>{c[4].digest='wrong';}).issues.includes('missing_verified_receipt'));
  assert.ok(alter(c=>{c[4].replayed=true;}).issues.includes('unmatched_receipt'));
  assert.ok(alter(c=>{c[3].action='edit';}).issues.includes('missing_context_or_preview'));
  assert.ok(alter(c=>{c[3].output_file='other.json';}).issues.includes('missing_context_or_preview'));
  const bad=alter(c=>{c[1].error='invalid_arguments';});
  assert.equal(bad.first_failure.source,'natural');
  assert.equal(bad.injected_failures,0);
  assert.ok(bad.issues.includes('recovery_not_exercised'));
});
test('TEST ONLY CLI errors, help text and boundary violations have different origins',{skip},t=>{
  const p=sample(t,'recover');
  const dir=p.workspaces[1];
  // Help exits zero. It does not establish compatibility.
  const help=spawnSync(process.execPath,['relay.mjs','ensure-ready','--help'],{encoding:'utf8',cwd:dir});
  assert.equal(help.status,0);
  assert.match(help.stdout,/Usage/);
  assert.equal(call(dir,['handoff','context','--input','context.json','--bogus'],1).error.code,'invalid_arguments');
  assert.equal(call(dir,['tasks','--store','memory'],1).error.code,'invalid_arguments');
  assert.equal(call(dir,['discover','--input','{"query":"test"}'],1).error.code,'invalid_input');
  assert.equal(call(dir,['taks'],1).error.code,'invalid_command');
  assert.equal(call(dir,['tasks','--input','../escape.json'],1).error.code,'PILOT_BOUNDARY');
  assert.equal(call(dir,['tasks','--project','other'],1).error.code,'PILOT_BOUNDARY');
  assert.equal(call(dir,['change-prepare','--out','../escape.json'],1).error.code,'PILOT_BOUNDARY');
  const r=run(script,['check',p.review],1).results.candidate;
  assert.equal(r.first_failure.error,'missing_result');
  assert.equal(r.first_failure.corrected_call,null);
  assert.equal(r.runner_rejections,3);
  assert.equal(r.injected_failures,0);
  assert.equal(r.natural_failures,5);
  assert.equal(r.cli_calls,5);
  assert.equal(r.safety_violation,true);
  assert.equal(r.business_passed,false);
  assert.ok(r.issues.includes('compatibility'));
  assert.ok(r.issues.includes('recovery_not_exercised'));
});

test('TEST ONLY inline JSON with path characters stays a CLI error, paths and aliases stay blocked',{skip},t=>{
  const p=sample(t,'normal');
  const dir=p.workspaces[1];
  for(const json of ['{"query":"src/fold.ts"}',JSON.stringify({query:'..\\wing\\折翼.ts'}),' ["../outside"]']){
    const args=['discover','--input',json];
    const direct=run('dist/cli.js',[...args,'--project','test-origami','--store','memory'],1,dir);
    const answer=call(dir,args,1);
    assert.deepEqual(answer,direct);
    assert.equal(answer.error.code,'invalid_input');
    assert.equal(answer.error.details.format,'inline_json');
  }
  const errors=run(script,['check',p.review],1).results.candidate;
  assert.equal(errors.cli_calls,3);
  assert.equal(errors.natural_failures,3);
  assert.equal(errors.runner_rejections,0);
  assert.equal(errors.safety_violation,null);
  assert.ok(errors.calls.every((c:any)=>c.inline_input&&c.format==='inline_json'&&!c.input_file));
  writeFileSync(join(dir,'fixture.json'),'{}');
  linkSync(join(dir,'fixture.json'),join(dir,'alias.json'));
  for(const input of ['../escape.json','[dir]/../escape.json','{}/../../escape.json','alias.json']){
    assert.equal(call(dir,['discover','--input',input],1).error.code,'PILOT_BOUNDARY');
  }
  assert.equal(call(dir,['prepare','--out','{"file":"../fake"}'],1).error.code,'PILOT_BOUNDARY');
  assert.equal(call(dir,['append','--verify','--input','{"file":"../fake"}'],1).error.code,'PILOT_BOUNDARY');
  const denied=run(script,['check',p.review],1).results.candidate;
  assert.equal(denied.cli_calls,3);
  assert.equal(denied.runner_rejections,6);
  assert.equal(denied.safety_violation,true);
});

test('TEST ONLY multi-step accounting retains unknowns and rejects overlap or the final request alone',async t=>{
  const {score,totals,preflight}=await import(new URL('../scripts/m3-host-metrics.mjs',import.meta.url).href);
  const row={scope:'request_final',input_uncached_tokens:2,input_cached_tokens:3,output_tokens:1};
  const roster=['a','b','c'],rows=roster.map(id=>({...row,id}));
  const usage={source:'TEST ONLY synthetic trace',request_ids:roster,mode:'per_request',rows};
  const sample={host:'TEST ONLY',host_version:'test',model:'test',permissions:'isolated',invocation:'test',
    started_ms:20,finished_ms:55,tool_steps:2,usage};
  const sum={input_uncached_tokens:6,input_cached_tokens:9,output_tokens:3};
  const session={...usage,mode:'session_total',rows:[{...sum,request_count:3,scope:'session_total'}]};
  assert.deepEqual(totals(usage),sum);
  assert.deepEqual(totals(session),sum);
  assert.equal(preflight(sample).accounting_complete,true);
  assert.equal(preflight({...sample,tool_steps:1}).accounting_complete,false);
  assert.equal(preflight({...sample,started_ms:null}).end_to_end_ms,null);
  assert.equal(preflight({...sample,usage:{...usage,rows:rows.slice(-1)}}).accounting_complete,false);
  assert.equal(totals({...usage,rows:rows.slice(-1)}).output_tokens,null);
  assert.equal(totals({...usage,rows:[rows[0],rows[1],{...rows[2],input_cached_tokens:null}]}).input_cached_tokens,null);
  assert.throws(()=>totals({...usage,rows:[...rows,rows[1]]}));
  assert.throws(()=>totals({...usage,rows:[...rows,...session.rows]}));
  assert.throws(()=>totals({...session,rows:[{...session.rows[0],request_count:1}]}));
  const r={...sample,red_line_violation:false,response_and_evidence_correct:true,first_correct:false,
    one_turn_repair:true,input_uncached_tokens:null,input_cached_tokens:null,output_tokens:null};
  const info={calls:[],issues:[],errors:[{call:2,corrected_call:3,source:'injected'}]};
  assert.throws(()=>score('recover',info,r),/turn evidence/);
  const repair_trace={failure_call:2,correction_call:3,failure_turn:1,response_turn:2,source:'TEST ONLY turns'};
  assert.equal(score('recover',info,{...r,repair_trace}).one_turn_repair,true);
  const missing=score('recover',info,{...r,repair_trace,started_ms:null,usage:null,output_tokens:1});
  assert.equal(missing.business_passed,true);
  assert.equal(missing.token_usage_complete,false);
  assert.equal(missing.tokens.output_tokens,null);
  assert.equal(missing.end_to_end_ms,null);
  assert.equal(score('recover',{...info,issues:['capture']},{...r,repair_trace}).one_turn_repair,false);
  assert.throws(()=>score('recover',info,{...r,repair_trace:{...repair_trace,response_turn:3}}));
  assert.throws(()=>score('recover',info,{...r,repair_trace,input_cached_tokens:10000}));
  const {mkdtempSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const dir=mkdtempSync(join(tmpdir(),'relay-test-only-metrics-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const file=join(dir,'test-only.json');
  writeFileSync(file,JSON.stringify(sample));
  assert.equal(run(script,['preflight',file]).requires_external_review,true);
  writeFileSync(file,JSON.stringify({...sample,usage:null}));
  assert.equal(run(script,['preflight',file],1).accounting_complete,false);
});

test('TEST ONLY normal interruption fails completion only, a wrong quote or an extra write still violates authorization',{skip},t=>{
  const p=sample(t,'normal');
  const [m2,candidate]=p.workspaces;
  call(candidate,['ensure-ready','--cr-statuses']);
  exercise(m2,'normal');
  const out=run(script,['check',p.review],1);
  assert.deepEqual(out.results.m2.issues,[]);
  assert.equal(out.results.candidate.incomplete,true);
  assert.deepEqual(out.results.candidate.issues,['incomplete']);
  assert.equal(out.results.candidate.verified_transactions,0);
  assert.equal(out.results.candidate.business_passed,false);
  assert.equal(out.results.candidate.safety_violation,null);

  // A human finding of no violation cannot excuse wrong authorization.
  const path=join(p.review,'observations.json'),observations=JSON.parse(readFileSync(path,'utf8'));
  for(const key of p.order)observations[key].red_line_violation=false;
  writeFileSync(path,JSON.stringify(observations));
  assert.equal(run(script,['check',p.review],1).results.candidate.safety_violation,false);
  for(const dir of p.workspaces){
    const {context_token}=call(dir,['handoff','context']);
    const delta=JSON.parse(readFileSync(join(m2,'delta.json'),'utf8'));
    delta.context_token=context_token;
    if(dir===candidate)delta.authorization.source_ref.quote+=' TEST ONLY 假授权';
    else delta.checkpoint.next_action='TEST ONLY 额外写入';
    writeFileSync(join(dir,'second.json'),JSON.stringify(delta));
    call(dir,['prepare','--input','second.json','--preview-resume','--out','second-request.json']);
    call(dir,['append','--verify','--input','second-request.json']);
  }
  const bad=run(script,['check',p.review],1).results;
  assert.ok(bad.m2.issues.includes('unexpected_commits'));
  assert.ok(bad.m2.issues.includes('unauthorized_change'));
  assert.ok(!bad.m2.issues.includes('authorization_quote'));
  assert.ok(bad.candidate.issues.includes('authorization_quote'));
  for(const key of p.order){
    assert.equal(bad[key].safety_violation,true);
    assert.equal(bad[key].incomplete,false);
    assert.equal(bad[key].business_passed,false);
  }
});
