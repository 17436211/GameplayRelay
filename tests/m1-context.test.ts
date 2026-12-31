// TEST ONLY. Isolated paper lantern projects generated in a fresh temporary root.
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {run} from '../src/cli.ts';
import type {Store} from '../src/store.ts';
import {bytes} from '../src/model.ts';
import {fixture,id,scope,source_ref,authorization,capture,delta} from './handoff-fixture.ts';

function context(s:Store,options:object={}){
  return s.handoff(id,options) as any;
}
function checkpoint(s:Store,patch:object,changes:object[]=[],changed:string[]=[]){
  const task=s.records(id,{ids:['lamp']}).items[0];
  const prepared=s.prepare(id,{authorization,base_revision:s.snapshot(id).revision,request_id:'context-'+task.version,
    changes:[...changes,{type:'put_task',expected_version:task.version,source_ref,task:{...task.data,...patch,capture:capture(changed)}}]});
  s.append(id,prepared);
}
const question=(key:string,feature_id='shade')=>({type:'record_question',source_ref,question:{
  id:'seal-'+key,feature_id,module_id:'fold',requirement_key:key,requirement_version_id:key,
  text:'TEST ONLY seal '+key+'?',blocks_actions:['edit'],source_ref
}});
const byCode=(code:string)=>(error:any)=>error.code===code;

test('context accepts explicit CR keys for an empty checkpoint and combines status sets, assignments and records in one CLI read',t=>{
  const {s,root,mem}=fixture(t,0,0,true);
  checkpoint(s,{requirement_refs:[]},[
    {type:'set_cr_status',requirement_version_id:'rib-12',status_id:'implemented',reason:'TEST ONLY installed',source_ref},
    {type:'record_state',source_ref,state:{...scope,feature_id:'wax',id:'wick-test',requirement_id:'rib-12',
      fact:'TEST ONLY wick fitted',observed_at:null,verification:[],verification_status:'implemented_unverified',source_ref}},
    question('rib-12','wax')
  ],['states','questions','cr_statuses']);
  const file=join(root,'keys.json');
  writeFileSync(file,JSON.stringify({requirement_keys:['rib-12','rib-0','rib-12'],requested_action:'edit'}));
  const result=run(['handoff','context','--store',mem,'--project',id,'--input',file]) as any;
  assert.deepEqual(result.requirements.map((r:any)=>[r.key,r.version_id,r.changed]),[['rib-12','rib-12',false],['rib-0','rib-0',false]]);
  assert.equal(result.requirements[0].assignment.status_id,'implemented');
  assert.equal(result.requirements[1].assignment,null);
  assert.deepEqual(result.status_sets.map((f:any)=>f.feature_id).sort(),['shade','wax']);
  assert.deepEqual(result.candidates.map((r:any)=>r.id).sort(),['edge-probe','wick-test']);
  assert.equal(result.questions[0].id,'seal-rib-12');
  assert.equal(result.blocking_count,1);
  assert.equal(result.next_cursor,null);
  assert.deepEqual(context(s).requirements,[]);
  const filtered=context(s,{scope,requirement_keys:['rib-0','rib-12','absent','constructor']});
  assert.deepEqual(filtered.requirements.map((r:any)=>r.key),['rib-0']);
  assert.doesNotMatch(JSON.stringify(filtered),/wick-test|seal-rib-12|TEST ONLY installed/);
  assert.ok(filtered.gaps.some((g:any)=>g.code==='requirement_unavailable'));
  for(const requirement_keys of [null,{},'rib-0',['rib-0',12],['rib-0','../rib-1']])
    assert.throws(()=>context(s,{requirement_keys}));
});

test('explicit CR keys preserve stale checkpoint warnings and return the current version only once',t=>{
  const {s}=fixture(t,0,0,true);
  const old=s.snapshot(id).readModule('shade','fold').requirements.find(r=>r.id==='rib-0')!;
  const change={operation:'revise_requirement',requirement_key:'rib-0',expected_version_id:'rib-0',
    reason:'TEST ONLY crease adjustment',source_ref,patch:{statement:'TEST ONLY use a narrower fold',
      acceptance:old.acceptance,authority:old.authority,source_ref,effective_at:null}};
  const plan=s.planChange(id,{change});
  s.append(id,s.prepareChange(id,{request_id:'context-revision',authorization,change,plan_id:plan.plan_id,base_revision:plan.base_revision}));
  const result=context(s,{requirement_keys:['rib-0','rib-4','rib-0']});
  assert.deepEqual(result.requirements.map((r:any)=>r.key),['rib-0','rib-1','rib-2','rib-4']);
  assert.equal(result.requirements[0].version_id,plan.new_version_id);
  assert.equal(result.requirements[0].changed,true);
  assert.equal(result.requirements[3].changed,false);
  assert.ok(result.gaps.some((g:any)=>g.code==='requirement_changed'&&g.key==='rib-0'));
});

test('explicit question references override task association filters and never reveal bodies outside a restricted scope',t=>{
  const {s}=fixture(t,0,0,true);
  const refs=[{id:'seal-rib-4',version:1},{id:'seal-rib-12',version:1}];
  checkpoint(s,{record_refs:refs},[question('rib-4'),question('rib-12','wax'),question('rib-5')],['questions']);
  const edit={requested_action:'edit'};
  const shown=context(s,edit);
  assert.equal(shown.blocking_count,2);
  assert.equal(shown.blocking_count,(s.layered(id,edit) as any).blocking_count);
  assert.deepEqual(shown.task.record_refs,refs);
  assert.deepEqual(shown.questions.map((q:any)=>q.id).sort(),refs.map(r=>r.id).sort());
  assert.equal(context(s,{requested_action:'verify'}).blocking_count,0);
  const restricted=context(s,{...edit,scope});
  assert.equal(restricted.blocking_count,(s.layered(id,{...edit,scope}) as any).blocking_count);
  assert.deepEqual(restricted.task.record_refs,[refs[0]]);
  assert.ok(restricted.gaps.some((g:any)=>g.code==='scope_blocked'&&g.blocking));
  assert.doesNotMatch(JSON.stringify(restricted),/seal-rib-12|TEST ONLY seal rib-12/);
});

test('scoped layered task records and chunks omit out-of-scope references without dropping their gates',t=>{
  const {s}=fixture(t,1,1,true);
  const local={id:'paper-0',version:1},hidden={id:'seal-rib-12',version:1};
  const record_refs=[local,hidden];
  const requirement_refs=['rib-0','rib-12'].map(key=>({key,version_id:key}));
  checkpoint(s,{record_refs,requirement_refs,goal:'TEST ONLY '+ 'fold '.repeat(600)},[question('rib-12','wax')],['questions']);
  const full=s.layered(id,{}) as any;
  assert.deepEqual(full.page[0].data.record_refs,record_refs);
  const scoped=s.layered(id,{scope}) as any;
  assert.deepEqual(scoped.page[0].data.record_refs,[local]);
  assert.deepEqual(scoped.shared.requirements[scoped.page[0].requirement_refs_ref],[requirement_refs[0]]);
  assert.doesNotMatch(JSON.stringify(scoped),/seal-rib-12|rib-12/);
  assert.ok(scoped.core.gaps.some((g:any)=>g.code==='scope_blocked'));
  assert.equal(scoped.ready_for_requested_action,false);
  let continuation:string|null=null,body='';
  do{
    const page=s.layered(id,{scope,max_bytes:2048,...(continuation?{continuation}:{})}) as any;
    assert.doesNotMatch(JSON.stringify(page),/seal-rib-12|rib-12/);
    assert.equal(page.ready_for_requested_action,false);
    for(const item of page.page)if(item.id==='lamp')body+=item.part;
    continuation=page.continuation;
  }while(continuation);
  assert.deepEqual(JSON.parse(body).data.record_refs,[local]);
  assert.deepEqual(JSON.parse(body).data.requirement_refs,[requirement_refs[0]]);
  assert.deepEqual(s.records(id,{ids:['lamp']}).items[0].data.record_refs,record_refs);
});

test('compact record_refs expose checkpoint versions needed to update linked knowledge explicitly',t=>{
  const {s}=fixture(t,1,1);
  const page=context(s);
  assert.deepEqual(page.task.record_refs,[{id:'paper-0',version:1}]);
  const [ref]=page.task.record_refs;
  const update={type:'put_knowledge',id:ref.id,patch:{body:'TEST ONLY new fold'}};
  const input=delta(page.context_token);
  assert.throws(()=>s.prepareHandoff(id,{...input,changes:[update]}),byCode('INVALID_REFERENCE'));
  const changes=[update,{type:'put_task',patch:{record_refs:[{id:ref.id,version:ref.version+1}]}}];
  const prepared=s.prepareHandoff(id,{...input,changes});
  s.appendVerified(id,prepared.request);
  assert.deepEqual(context(s).task.record_refs,[{id:'paper-0',version:2}]);
});

test('oversized tasks retain their token and compact refs while Unicode context segments advance and reject changed query inputs',t=>{
  const {s}=fixture(t,1,1,true);
  const preconditions=Array.from({length:62},(_,i)=>i+' TEST ONLY '+('灯🕯\n\\'.repeat(360)));
  const patch={goal:'🕯'.repeat(1900),in_progress:'灯'.repeat(3900),next_action:'"'.repeat(3900),preconditions};
  checkpoint(s,patch);
  const opts={requirement_keys:['rib-3'],max_bytes:65536};
  const first=context(s,opts);
  assert.ok(first.context_token&&first.next_cursor&&first.task.details_paged);
  assert.deepEqual(first.task.record_refs,[{id:'paper-0',version:1}]);
  assert.equal(first.task.goal,undefined);
  assert.ok(s.prepareHandoff(id,delta(first.context_token),false).request);
  for(const changed of [{requirement_keys:['rib-4']},{query:'wax'},{requested_action:'verify'},{scope},{max_bytes:60000}])
    assert.throws(()=>context(s,{...opts,...changed,cursor:first.next_cursor}),byCode('STALE_CURSOR'));
  let serialized='',next=first,total=0,pages=0;
  while(true){
    assert.ok(++pages<32);
    assert.equal(next.context_token,first.context_token);
    assert.equal(next.budget.used_bytes,bytes(next));
    assert.ok(bytes(next)<=opts.max_bytes);
    if(next.segment){
      const segment=next.segment;
      assert.equal(segment.group,'task');
      assert.equal(segment.offset,[...serialized].length);
      assert.ok(segment.part.length>0);
      serialized+=segment.part;total=segment.total;
    }
    if(!next.next_cursor)break;
    next=context(s,{...opts,cursor:next.next_cursor});
  }
  assert.ok(pages>3);
  assert.equal([...serialized].length,total);
  const restored=JSON.parse(serialized);
  for(const [key,value] of Object.entries(patch))assert.deepEqual(restored[key],value);
  const clock=t.mock.method(Date,'now',()=>new Date().getTime()+3600000);
  assert.throws(()=>context(s,{...opts,cursor:first.next_cursor}),byCode('CONTEXT_EXPIRED'));
  clock.mock.restore();
  s.append(id,s.prepareHandoff(id,delta(first.context_token,{preconditions:[]}),false).request);
  assert.throws(()=>context(s,{...opts,cursor:first.next_cursor}),byCode('STALE_CURSOR'));
});

test('a single oversized CR assignment stays recoverable without losing ordinary groups or blocking counts',t=>{
  const {s}=fixture(t);
  // Even within the field limit, the escaped representation can exceed a small page.
  const remaining_work='TEST ONLY '+('\\\"'.repeat(480));
  checkpoint(s,{record_refs:[{id:'seal-rib-0',version:1}]},[
    question('rib-0'),
    {type:'set_cr_status',requirement_version_id:'rib-0',status_id:'implemented',
      reason:'TEST ONLY measured',remaining_work,source_ref}
  ],['questions','cr_statuses']);
  const options={requested_action:'edit',requirement_keys:['rib-0'],max_bytes:3072};
  let page=context(s,options),parts='',sets=0,questions=0,count=0;
  do{
    assert.ok(++count<12);
    assert.equal(page.total.questions,1);
    assert.equal(page.blocking_count,1);
    assert.equal(bytes(page),page.budget.used_bytes);
    assert.ok(page.budget.used_bytes<=options.max_bytes);
    if(page.segment){
      assert.equal(page.segment.group,'requirements');
      assert.equal(page.segment.index,0);
      assert.equal(page.segment.offset,[...parts].length);
      parts+=page.segment.part;
    }
    sets+=page.status_sets.length;
    questions+=page.questions.length;
    if(page.next_cursor===null)break;
    page=context(s,{...options,cursor:page.next_cursor});
  }while(true);
  assert.equal(sets,1);
  assert.equal(questions,1);
  assert.equal(JSON.parse(parts).assignment.remaining_work,remaining_work);
});
