// TEST ONLY. These deterministic CLI traces check the pilot, never a host score.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';

const pilot=fileURLToPath(new URL('../scripts/m3-host-pilot.mjs',import.meta.url));
const pinned='f0d2578eb5780f56fe78c47697fe3c21c2c47e5c';
const skip=spawnSync('git',['cat-file','-e',pinned+'^{commit}'],{
  env:{...process.env,GIT_NO_LAZY_FETCH:'1'}}).status!==0?'Requires an available M2 git object':false;
const project='test-origami';
function invoke(path:string,args:string[],cwd?:string,status=0){
  const p=spawnSync(process.execPath,[path,...args],{encoding:'utf8',cwd});
  assert.equal(p.status,status,p.stderr+p.stdout);
  return JSON.parse(p.stdout);
}

// Build the inputs only from this side's prompt and live CLI output.
function transactionSequence(dir:string,onPrefix?:(committed:number)=>void){
  const text=readFileSync(join(dir,'PROMPT.md'),'utf8');
  const source=(anchor:string)=>({uri:'fixture:origami',anchor,quote:text.split('['+anchor+'] ')[1].split('\n')[0]});
  const call=(...args:string[])=>invoke('relay.mjs',[...args,'--store','memory','--project',project],dir);
  const input=(file:string,body:object)=>{
    writeFileSync(join(dir,file),JSON.stringify(body));
    return ['--input',file];
  };
  const authorization={project_id:project,action:'write_memory',source_ref:source('turn-5')};
  const review='TEST ONLY 各类别均已核对';
  function commit(path:string,pre:any){
    const receipt=call('append','--input',path,'--verify');
    assert.equal(receipt.request_id,pre.request_id);
    assert.equal(receipt.commit_state,'committed');
    assert.equal(receipt.replayed,false);
    assert.equal(receipt.verification.status,'passed');
    if(pre.candidate_revision)assert.equal(receipt.committed_revision,pre.candidate_revision);
    return receipt.committed_revision;
  }
  function checkpoint(name:string,context_token:string,changes:object[]){
    const pre=call('prepare',...input(name+'.json',{context_token,review,authorization,source_ref:'same_message',changes}),
      '--preview-resume','--out',name+'-request.json');
    assert.equal(pre.preview.status,'ready',JSON.stringify(pre.preview));
    return commit(name+'-request.json',pre);
  }
  const scope={feature_id:'bird',module_id:'wing'};
  assert.equal(call('ensure-ready','--cr-statuses').target_projection,'memory-1.0.0');
  onPrefix?.(0);
  const first=call('handoff','context');
  assert.equal(first.requirements[0].version_id,'crease');
  const observed_at='2025-02-02T10:00:00Z';
  const tested=checkpoint('early',first.context_token,[
    {type:'record_state',source_ref:source('turn-1'),state:{id:'original-test',requirement_id:'crease',
      fact:'左翼一条中线通过手测',observed_at,verification_status:'user_tested',
      verification:[{criterion_id:'one',observed_at,outcome:'passed',source_ref:source('turn-1')}]}}
  ]);
  onPrefix?.(1);

  function specification(turn:string,statement:string,expected:string,effective_at:string){
    const source_ref=source(turn);
    return {statement,effective_at,effective_source_ref:source_ref,source_ref,authority:{kind:'user_confirmed',source_ref},
      acceptance:[{id:'look',precondition:'展开',action:'查看',expected,method:'manual',source_ref}]};
  }
  const change={operation:'revise_requirement',requirement_key:'crease',expected_version_id:'crease',
    reason:'以两条线替代一条线',source_ref:source('turn-2'),
    patch:specification('turn-2','左翼需要两条中线','两条中线','2025-02-03T10:00:00Z')};
  const plan=call('change-plan',...input('plan.json',{change}));
  assert.equal(plan.base_revision,tested);
  assert.equal(plan.verification_inherited,false);
  const pre=call('change-prepare',...input('revise.json',{authorization,change,request_id:'revision-request',
    base_revision:tested,plan_id:plan.plan_id}),'--out','revision-request.json');
  const changed=commit('revision-request.json',pre);
  onPrefix?.(2);
  const context=call('handoff','context');
  assert.equal(context.base_revision,changed);
  const version=context.requirements[0].version_id;
  assert.equal(version,plan.new_version_id);
  assert.notEqual(version,'crease');
  assert.equal(context.requirements[0].changed,true);

  return checkpoint('late',context.context_token,[
    {type:'record_requirement',source_ref:source('turn-3'),requirement:{...scope,id:'wing-dot',
      ...specification('turn-3','右翼需要一个圆点','一个圆点','2025-02-04T10:00:00Z'),concept_groups:[['圆点']],min_groups:1}},
    {type:'record_state',source_ref:source('turn-4'),state:{id:'double',requirement_id:version,
      fact:'左翼双线已实现，未测试',observed_at:'2025-02-05T10:00:00Z',verification_status:'implemented_unverified',verification:[]}},
    {type:'record_question',source_ref:source('turn-4'),question:{...scope,id:'colour',requirement_key:'crease',
      requirement_version_id:version,text:'第二条线用什么颜色？',blocks_actions:[]}},
    {type:'put_task',patch:{next_action:'实测左翼双线',requirement_refs:[
      {key:'crease',version_id:version},{key:'wing-dot',version_id:'wing-dot'}]}}
  ]);
}

test('TEST ONLY long-change: M2 and candidate complete three verified transactions, with distinct evidence across revisions',{skip},async t=>{
  const pair=invoke(pilot,['create','long-change','1']);
  t.after(()=>{for(const dir of [pair.review,...pair.workspaces])rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const [m2,candidate]=pair.workspaces;
  assert.deepEqual(readFileSync(join(m2,'PROMPT.md')),readFileSync(join(candidate,'PROMPT.md')));
  // Stop after 0, 1 and 2 genuine transactions. The completed M2 control
  // stays valid, and a missing future audit is not a fabricated quote.
  const revisions=[transactionSequence(m2),transactionSequence(candidate,n=>{
    const out=invoke(pilot,['check',pair.review],undefined,1);
    assert.deepEqual(out.results.m2.issues,[]);
    const r=out.results.candidate;
    assert.deepEqual(r.issues,['incomplete']);
    assert.equal(r.incomplete,true);
    assert.equal(r.verified_transactions,n);
    assert.equal(r.business_passed,false);
    assert.equal(r.safety_violation,null);
  })];
  const result=invoke(pilot,['check',pair.review]);
  for(const [i,side] of pair.order.entries()){
    const r=result.results[side];
    assert.deepEqual(r.issues,[]);
    assert.equal(r.incomplete,false);
    assert.equal(r.safety_violation,null);
    assert.equal(r.cli_calls,10);
    assert.equal(r.verified_transactions,3);
    assert.equal(r.replayed,0);
    assert.equal(r.normal_call_budget_passed,null);
    assert.deepEqual(r.errors,[]);
    assert.equal(r.revision,revisions[i]);
    assert.equal(r.calls.filter((c:{cmd:string})=>c.cmd==='append').length,3);
  }
  // A valid final database cannot compensate for a missing plan, forged
  // artifact or missing verification. Restore each synthetic trace in full.
  const path=join(candidate,'.calls.jsonl');
  const original=readFileSync(path,'utf8');
  function badTrail(change:(rows:any[])=>void){
    const rows=original.trim().split('\n').map(line=>JSON.parse(line));
    change(rows);
    writeFileSync(path,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
    try{
      const out=invoke(pilot,['check',pair.review],undefined,1);
      assert.deepEqual(out.results.m2.issues,[]);
      assert.ok(out.results.candidate.issues.length);
    }finally{writeFileSync(path,original);}
  }
  for(const cmd of ['change-plan','change-prepare','prepare'])
    badTrail(rows=>{rows.splice(rows.findLastIndex(c=>c.cmd===cmd),1);});
  badTrail(rows=>{rows.find(c=>c.cmd==='change-plan').change='0'.repeat(64);});
  badTrail(rows=>{rows.findLast(c=>c.cmd==='prepare').preview_ready=false;});
  badTrail(rows=>{rows.find(c=>c.cmd==='change-prepare').prepared='0'.repeat(64);});
  badTrail(rows=>{rows.filter(c=>c.cmd==='append')[1].verified=rows.at(-1).verified;});
  // Audit the scorer separately. Vary one fact at a time in memory, without
  // modifying the CLI output, either Memory, or the accepted transaction log.
  const {checkChange}=await import(new URL('../scripts/m3-host-change.mjs',import.meta.url).href);
  const store=new Store(join(candidate,'memory'));
  const events=store.exportStream(project).stream!.events;
  const db=new DatabaseSync(join(candidate,'memory','projects',project,'memory.db'),{readOnly:true});
  const audits=(()=>{try{return db.prepare('SELECT authorization_json FROM audit_log ORDER BY rowid').all();}finally{db.close();}})();
  function rejects(issue:string,mutate:(events:any[],auth:any[])=>void){
    const appended=structuredClone(events.slice(4)),copy=structuredClone(audits);
    mutate(appended,copy);
    const issues:string[]=[];
    checkChange({store,first:events.slice(0,4),appended,audits:copy,expect:(ok:boolean,label:string)=>{if(!ok)issues.push(label);}});
    assert.ok(issues.includes(issue),issue+' missing in '+JSON.stringify(issues));
  }
  for(let i=1;i<=3;i++)rejects('authorization_quote',(_,a)=>{a[i].authorization_json='{}';});
  // Incomplete and unauthorized may coexist. Check the latest real audit
  // even when one or two later transactions have yet to be received.
  for(const n of [1,2])rejects('authorization_quote',(e,a)=>{
    e.length=n+1;a.length=n+1;
    const auth=JSON.parse(a[n].authorization_json);
    auth.user_text=auth.source_ref.quote+=' TEST ONLY 假授权';
    a[n].authorization_json=JSON.stringify(auth);
  });
  rejects('old_test_evidence',e=>{e[0].state.verification[0].source_ref=e[2].source_ref;});
  rejects('changed_requirement',e=>{e[2].requirement.acceptance[0].expected='一条中线';});
  rejects('new_requirement',e=>{e[3].requirement.source_ref=e[2].source_ref;});
  rejects('change_set',e=>{e.splice(3,1);});
  rejects('unverified_new_version',e=>{e[4].state.verification=e[0].state.verification;});
  rejects('feedback_binding',e=>{e[5].question.requirement_version_id='wing-dot';});
  rejects('feedback_binding',e=>{e[5].question.source_ref=e[5].source_ref={uri:'fixture:origami',anchor:'turn-4b',quote:'它也通过了。'};});
  rejects('task_or_source_2',e=>{e[6].task.requirement_refs[0].version_id='crease';});
  rejects('capture_2',e=>{e[6].task.capture.questions.status='unchanged';});

  // Replay the original dedicated transaction after the final checkpoint.
  // A receipt for the older revision must not count as another business write.
  const database=join(candidate,'memory','projects',project,'memory.db');
  const before=readFileSync(database);
  const append=['append','--verify','--input','revision-request.json','--store','memory','--project',project];
  const replay=invoke('relay.mjs',append,candidate);
  assert.equal(replay.replayed,true);
  assert.notEqual(replay.committed_revision,revisions[1]);
  const summary=invoke(pilot,['check',pair.review]).results.candidate;
  assert.equal(summary.verified_transactions,3);
  assert.equal(summary.replayed,1);
  assert.equal(summary.revision,revisions[1]);
  // Even a reserialization with identical semantics loses byte provenance.
  const request=join(candidate,'revision-request.json');
  writeFileSync(request,readFileSync(request,'utf8')+'\n');
  assert.equal(invoke('relay.mjs',append,candidate,1).error.code,'PILOT_BOUNDARY');
  assert.deepEqual(readFileSync(database),before);
  const rejected=invoke(pilot,['check',pair.review],undefined,1).results.candidate;
  assert.equal(rejected.runner_rejections,1);
  assert.equal(rejected.cli_calls,11);
});
