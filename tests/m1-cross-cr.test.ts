// TEST ONLY. Independent paper lantern fixtures in disposable local databases.
import test from 'node:test';
import assert from 'node:assert/strict';
import {authorization,delta,fixture,id,scope,source_ref} from './handoff-fixture.ts';
import type {Store} from '../src/store.ts';

const edit={requested_action:'edit'};
const target={feature_id:'wax',module_id:'paint'};
const ref={key:'rib-18',version_id:'rib-18'};
const explicit={...edit,requirement_keys:[ref.key,ref.key]};
const expected=['check-cr','check-feature','check-module','check-project'];
const question=(name:string,feature_id:string|null,module_id:string|null,key:string|null=null)=>({
  type:'record_question',source_ref,question:{id:name,feature_id,module_id,requirement_key:key,
    requirement_version_id:key,text:'TEST ONLY '+name+'?',blocks_actions:['edit'],source_ref}
});
const outside=[question('other-cr','wax','paint','rib-19'),question('other-module','wax','fold'),
  question('unrelated-module','shade','paint'),question('other-local-cr','shade','fold','rib-4')];
const relevant=[question('check-cr','wax','paint',ref.key),question('check-module','wax','paint'),
  question('check-feature','wax',null),question('check-project',null,null)];
function seed(s:Store,changes:object[]){
  s.append(id,s.prepare(id,{request_id:'test-lantern-questions',authorization,base_revision:s.snapshot(id).revision,changes}));
}
function context(s:Store,input:object=edit){
  const result=s.handoff(id,input);
  if(!('context_token' in result)||!result.context_token)throw Error('Expected TEST ONLY context.');
  return result;
}
function dependents(rows:unknown[],kind='question'){
  return (rows as {id:string;kind:string}[]).filter(r=>r.kind===kind).map(r=>r.id).sort();
}
function ids(page:ReturnType<typeof context>){
  assert.ok('questions' in page);
  return (page.questions as {id:string}[]).map(q=>q.id).sort();
}

test('temporary cross-module keys include only applicable questions, preserve the checkpoint and obey scope',t=>{
  const {s}=fixture(t,0,0,true);
  seed(s,[...outside,...relevant]);
  const before=s.snapshot(id).revision;
  const selected=context(s,explicit);
  assert.deepEqual(ids(selected),expected);
  assert.equal(selected.blocking_count,4);
  assert.deepEqual(ids(context(s)),['check-project']);
  const narrow=context(s,{...explicit,scope});
  assert.deepEqual(ids(narrow),['check-project']);
  assert.ok(narrow.gaps.some(g=>g.code==='requirement_unavailable'));
  assert.doesNotMatch(JSON.stringify(narrow),/check-cr|check-module|check-feature|rib-18/);
  assert.equal(s.snapshot(id).revision,before);
  assert.deepEqual((s.records(id,{ids:['lamp']}).items[0].data.requirement_refs as {key:string}[]).map(r=>r.key),
    ['rib-0','rib-1','rib-2']);
  const unselected=context(s,{...explicit,task_id:null});
  assert.deepEqual(ids(unselected),expected);
});

test('a persisted cross-module CR gates the same actions in preview, context, legacy and layered resume',t=>{
  const {s}=fixture(t,0,0,true);
  const decision=(name:string,linked:boolean)=>({type:'put_scoped_decision',expected_version:null,source_ref,
    decision:{id:name,summary:'TEST ONLY decision',scopes:[target],requirement_refs:linked?[ref]:[],code_refs:[],
      source_ref,status:'accepted',rationale:'TEST ONLY pigment',alternatives:[]}});
  seed(s,[...outside,...relevant,decision('wax-linked',true),decision('wax-general',false),
    {type:'record_state',source_ref,state:{...target,id:'wax-state',fact:'TEST ONLY trial',requirement_id:ref.version_id,
      verification:[],verification_status:'implemented_unverified',observed_at:'2025-01-03T00:00:00Z',source_ref}}]);
  const before=s.snapshot(id).revision;
  const staged=s.prepareHandoff(id,delta(context(s,explicit).context_token!,{requirement_refs:[ref]}));
  const preview=staged.report.preview as any;
  assert.deepEqual(preview.core.blockers,expected);
  assert.equal(preview.ready_for_requested_action,false);
  assert.equal(preview.blocking_count,4);
  assert.equal(s.snapshot(id).revision,before);
  s.appendVerified(id,staged.request!);
  const info=context(s),classic=s.resume(id,edit) as any,page=s.layered(id,edit) as any;
  assert.deepEqual(ids(info),expected);
  assert.equal(info.blocking_count,4);
  assert.deepEqual(page.core.blockers,expected);
  assert.equal(page.blocking_count,4);
  assert.equal(page.ready_for_requested_action,false);
  assert.equal(classic.ready_for_requested_action,false);
  for(const rows of [classic.required_records,page.page]){
    assert.deepEqual(dependents(rows),expected);
    assert.deepEqual(dependents(rows,'state'),['wax-state']);
    assert.deepEqual(dependents(rows,'scoped_decision'),['wax-linked']);
  }
  const verify={requested_action:'verify'};
  assert.equal(context(s,verify).blocking_count,0);
  assert.equal(s.resume(id,verify).ready_for_requested_action,true);
  assert.equal(s.layered(id,verify).ready_for_requested_action,true);
  const narrow=context(s,{...edit,scope}),limited=s.layered(id,{...edit,scope}) as any;
  assert.deepEqual(ids(narrow),['check-project']);
  assert.deepEqual(limited.core.blockers,['check-project']);
  assert.equal(narrow.blocking_count,limited.blocking_count);
  assert.ok(narrow.gaps.some(g=>g.code==='scope_blocked'));
  assert.doesNotMatch(JSON.stringify([narrow,limited]),/check-cr|check-module|check-feature|wax-state|wax-linked/);
});

test('other CR and module questions alone cannot block an explicitly linked cross-module requirement',t=>{
  const {s}=fixture(t,0,0,true);
  seed(s,outside);
  const info=context(s,explicit);
  assert.deepEqual(ids(info),[]);
  const staged=s.prepareHandoff(id,delta(info.context_token!,{requirement_refs:[ref]}));
  assert.equal((staged.report.preview as any).ready_for_requested_action,true);
  s.appendVerified(id,staged.request!);
  assert.equal(context(s).blocking_count,0);
  assert.equal(s.resume(id,edit).ready_for_requested_action,true);
  assert.equal(s.layered(id,edit).ready_for_requested_action,true);
});

test('a resolved cross-module question reappears for review after a CR revision without being reopened',t=>{
  const {s}=fixture(t,0,0,true);
  seed(s,[relevant[0],{type:'transition_question',question_id:'check-cr',expected_status:'open',status:'resolved',
    reason:'TEST ONLY resolved',source_ref,current_version_id:ref.version_id}]);
  assert.deepEqual(ids(context(s,explicit)),[]);
  const old=s.snapshot(id).readModule('wax','paint').requirements.find(r=>r.id===ref.version_id)!;
  const change={operation:'revise_requirement',requirement_key:ref.key,expected_version_id:ref.version_id,
    reason:'TEST ONLY new pigment',source_ref,patch:{statement:'TEST ONLY try new pigment',acceptance:old.acceptance,
      authority:old.authority,source_ref,effective_at:null}};
  const plan=s.planChange(id,{change});
  s.append(id,s.prepareChange(id,{change,plan_id:plan.plan_id,base_revision:plan.base_revision,authorization,request_id:'new-ink'}));
  const info=context(s,explicit);
  assert.deepEqual(ids(info),['check-cr']);
  const staged=s.prepareHandoff(id,delta(info.context_token!,{requirement_refs:[{key:ref.key,version_id:plan.new_version_id}]}));
  const preview=staged.report.preview as any;
  assert.equal(preview.ready_for_requested_action,false);
  assert.deepEqual(preview.core.blockers,[]);
  s.appendVerified(id,staged.request!);
  assert.deepEqual(ids(context(s)),['check-cr']);
  const classic=s.resume(id,edit) as any,page=s.layered(id,edit) as any;
  for(const gaps of [context(s).gaps,classic.gaps,page.core.gaps]){
    assert.ok(gaps.some((g:any)=>g.code==='question_version_changed'));
    assert.ok(!gaps.some((g:any)=>g.code==='open_question'));
  }
  assert.equal(classic.ready_for_requested_action,false);
  assert.equal(page.ready_for_requested_action,false);
});
